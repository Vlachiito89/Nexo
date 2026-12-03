import dotenv from 'dotenv';
import Fastify, { FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// npm workspaces starts this package from apps/api; load the shared project .env explicitly.
dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });

declare module 'fastify' {
  interface FastifyInstance { authenticate: (request: FastifyRequest) => Promise<void> }
}

const app = Fastify({ logger: true });
const port = Number(process.env.API_PORT || 3001);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const uploadDir = process.env.UPLOAD_DIR || './uploads';

await app.register(cors, { origin: process.env.WEB_ORIGIN?.split(',') || true });
await app.register(jwt, { secret: process.env.JWT_SECRET || 'development-only-change-me' });
await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
app.decorate('authenticate', async (request: FastifyRequest) => { await request.jwtVerify(); });
async function requireAdmin(request: FastifyRequest, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
  await request.jwtVerify();
  if ((request.user as { role?: string }).role !== 'ADMIN') return reply.code(403).send({ message: 'Esta acción requiere permisos de administrador.' });
}

async function initialize() {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  // schema is intentionally idempotent; ENUM error on later startup is ignored.
  await pool.query(sql).catch(async (error: Error) => {
    if (!error.message.includes('already exists')) throw error;
    await pool.query(sql.replace("CREATE TYPE notification_status AS ENUM ('DRAFT', 'SCHEDULED', 'SENT', 'CANCELLED');", ''));
  });
  // Backwards-compatible migration for the first MVP database created before credentials existed.
  await pool.query("ALTER TABLE employees ALTER COLUMN email DROP NOT NULL");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS password_hash TEXT");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT true");
  await pool.query("ALTER TABLE employees ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'EMPLOYEE'");
  const admin = await pool.query('SELECT id FROM employees WHERE email = $1', ['admin@empresa.local']);
  if (!admin.rowCount) {
    await pool.query('INSERT INTO employees (employee_code, full_name, email, password_hash, must_change_password, role) VALUES ($1,$2,$3,$4,false,$5)', ['ADMIN', 'Administrador inicial', 'admin@empresa.local', await bcrypt.hash(process.env.INITIAL_ADMIN_PASSWORD || 'Cambiar123!', 12), 'ADMIN']);
  } else {
    await pool.query("UPDATE employees SET password_hash=COALESCE(password_hash,$1), must_change_password=false, role='ADMIN' WHERE email=$2", [await bcrypt.hash(process.env.INITIAL_ADMIN_PASSWORD || 'Cambiar123!', 12), 'admin@empresa.local']);
  }
}

app.get('/health', async () => ({ ok: true }));

app.post('/auth/login', async (request, reply) => {
  const { identifier, email, password } = request.body as { identifier?: string; email?: string; password: string };
  const value = (identifier || email || '').trim();
  const { rows } = await pool.query('SELECT id, employee_code, full_name, password_hash, must_change_password, role FROM employees WHERE active=true AND (employee_code=$1 OR email=$1)', [value]);
  const employee = rows[0];
  if (!employee?.password_hash || !await bcrypt.compare(password || '', employee.password_hash)) return reply.code(401).send({ message: 'Credenciales inválidas' });
  return { token: app.jwt.sign({ employeeId: employee.id, identifier: employee.employee_code, role: employee.role }, { expiresIn: '8h' }), mustChangePassword: employee.must_change_password, name: employee.full_name };
});
app.post('/auth/change-password', { preHandler: app.authenticate }, async (request, reply) => {
  const { currentPassword, newPassword } = request.body as { currentPassword: string; newPassword: string };
  if (!newPassword || newPassword.length < 10) return reply.code(400).send({ message: 'La nueva contraseña debe tener al menos 10 caracteres.' });
  const user = request.user as { employeeId: string }; const { rows } = await pool.query('SELECT password_hash FROM employees WHERE id=$1', [user.employeeId]);
  if (!rows[0]?.password_hash || !await bcrypt.compare(currentPassword || '', rows[0].password_hash)) return reply.code(401).send({ message: 'La contraseña actual no es válida.' });
  await pool.query('UPDATE employees SET password_hash=$1, must_change_password=false WHERE id=$2', [await bcrypt.hash(newPassword, 12), user.employeeId]);
  return reply.code(204).send();
});

app.get('/employees', { preHandler: requireAdmin }, async () => {
  const { rows } = await pool.query(`SELECT e.id, e.employee_code, e.full_name, e.email, e.active,
    coalesce(json_agg(json_build_object('id', g.id, 'name', g.name)) FILTER (WHERE g.id IS NOT NULL), '[]') AS groups
    FROM employees e LEFT JOIN employee_groups eg ON eg.employee_id=e.id LEFT JOIN groups g ON g.id=eg.group_id
    WHERE e.active=true GROUP BY e.id ORDER BY e.full_name`);
  return rows;
});
app.get('/groups', { preHandler: requireAdmin }, async () => (await pool.query('SELECT id, name FROM groups ORDER BY name')).rows);

app.post('/groups', { preHandler: requireAdmin }, async (request, reply) => {
  const { name } = request.body as { name: string };
  if (!name?.trim()) return reply.code(400).send({ message: 'El nombre del grupo es obligatorio' });
  try {
    const { rows } = await pool.query('INSERT INTO groups (name) VALUES ($1) RETURNING id, name', [name.trim()]);
    return reply.code(201).send(rows[0]);
  } catch (error: unknown) {
    if ((error as { code?: string }).code === '23505') return reply.code(409).send({ message: 'Ya existe un grupo con ese nombre' });
    throw error;
  }
});
app.delete('/groups/:id', { preHandler: requireAdmin }, async (request, reply) => {
  const { rowCount } = await pool.query('DELETE FROM groups WHERE id=$1', [(request.params as { id: string }).id]);
  return rowCount ? reply.code(204).send() : reply.code(404).send({ message: 'Grupo no encontrado' });
});

app.post('/employees', { preHandler: requireAdmin }, async (request, reply) => {
  const input = request.body as { employeeCode: string; fullName: string; email: string; groupIds?: string[] };
  if (!input.employeeCode?.trim() || !input.fullName?.trim() || !input.email?.trim()) return reply.code(400).send({ message: 'Código, nombre y correo son obligatorios' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('INSERT INTO employees (employee_code, full_name, email) VALUES ($1,$2,$3) RETURNING id, employee_code, full_name, email, active', [input.employeeCode.trim(), input.fullName.trim(), input.email.trim().toLowerCase()]);
    for (const groupId of input.groupIds || []) await client.query('INSERT INTO employee_groups (employee_id, group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rows[0].id, groupId]);
    await client.query('COMMIT');
    return reply.code(201).send(rows[0]);
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') return reply.code(409).send({ message: 'El código o correo ya está registrado' });
    throw error;
  } finally { client.release(); }
});
app.put('/employees/:id/groups', { preHandler: requireAdmin }, async (request, reply) => {
  const { groupIds } = request.body as { groupIds: string[] };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const exists = await client.query('SELECT id FROM employees WHERE id=$1 AND active=true', [(request.params as { id: string }).id]);
    if (!exists.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ message: 'Empleado no encontrado' }); }
    await client.query('DELETE FROM employee_groups WHERE employee_id=$1', [(request.params as { id: string }).id]);
    for (const groupId of groupIds || []) await client.query('INSERT INTO employee_groups (employee_id, group_id) VALUES ($1,$2)', [(request.params as { id: string }).id, groupId]);
    await client.query('COMMIT'); return reply.code(204).send();
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});
app.delete('/employees/:id', { preHandler: requireAdmin }, async (request, reply) => {
  const { rowCount } = await pool.query('UPDATE employees SET active=false WHERE id=$1', [(request.params as { id: string }).id]);
  return rowCount ? reply.code(204).send() : reply.code(404).send({ message: 'Empleado no encontrado' });
});

type ImportRow = { employeeCode: string; fullName: string; email: string | null; groups: string[]; row: number };
function parseCsv(content: string): string[][] {
  // Excel in Spanish-speaking Windows normally exports semicolon-delimited CSV.
  // Pick one delimiter from the header so commas inside names such as "GONZALEZ, WILLIAM" stay intact.
  const firstLine = content.split(/\r?\n/, 1)[0] || '';
  const delimiter = firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  for (let i = 0; i < content.length; i++) {
    const char = content[i]; const next = content[i + 1];
    if (char === '"' && quoted && next === '"') { cell += '"'; i++; }
    else if (char === '"') quoted = !quoted;
    else if (char === delimiter && !quoted) { row.push(cell.trim()); cell = ''; }
    else if ((char === '\n' || char === '\r') && !quoted) { if (char === '\r' && next === '\n') i++; row.push(cell.trim()); if (row.some(Boolean)) rows.push(row); row = []; cell = ''; }
    else cell += char;
  }
  row.push(cell.trim()); if (row.some(Boolean)) rows.push(row); return rows;
}
function normalizeHeader(value: string) { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
function parseImport(content: string) {
  const records = parseCsv(content); if (!records.length) return { rows: [] as ImportRow[], errors: ['El archivo está vacío'] };
  const headers = records[0].map(normalizeHeader); const index = (...names: string[]) => headers.findIndex(header => names.includes(header));
  const code = index('codigo', 'cedula', 'codigo_empleado', 'employee_code'); const name = index('nombre', 'nombre completo', 'nombre_completo', 'full_name'); const email = index('correo', 'email'); const groups = index('grupo', 'grupos', 'area', 'areas');
  const city = index('ciudad'); const costCode = index('c.costo', 'costo', 'centro_costo'); const costName = index('nombre c.costo', 'nombre_c.costo', 'nombre centro costo'); const branch = index('sucursal'); const sectionCode = index('cod. seccion', 'cod seccion', 'seccion'); const sectionName = headers.lastIndexOf('descripcion'); const positionCode = index('cod. cargo', 'cod cargo'); const positionName = headers.indexOf('descripcion'); const status = index('estado');
  if (code < 0 || name < 0) return { rows: [] as ImportRow[], errors: ['El encabezado debe incluir: Cedula (o codigo) y Nombre Completo (o nombre). Correo y grupos son opcionales.'] };
  const errors: string[] = []; const rows: ImportRow[] = [];
  records.slice(1).forEach((values, indexRow) => { const row = indexRow + 2; const employeeCode = (values[code] || '').trim(); const fullName = (values[name] || '').trim(); const address = email < 0 ? '' : (values[email] || '').trim().toLowerCase(); if (status >= 0 && !normalizeHeader(values[status] || '').includes('activo')) { errors.push(`Fila ${row}: omitida porque el estado no es ACTIVO.`); return; } if (!employeeCode || !fullName) { errors.push(`Fila ${row}: faltan cédula/código o nombre.`); return; } if (address && !/^\S+@\S+\.\S+$/.test(address)) { errors.push(`Fila ${row}: el correo no es válido.`); return; } const automaticGroups = [city >= 0 && values[city] ? `Ciudad: ${values[city].trim()}` : '', costCode >= 0 && values[costCode] ? `Centro de costo: ${values[costCode].trim()}${costName >= 0 && values[costName] ? ` — ${values[costName].trim()}` : ''}` : '', branch >= 0 && values[branch] ? `Sucursal: ${values[branch].trim()}` : '', sectionCode >= 0 && values[sectionCode] ? `Sección: ${values[sectionCode].trim()}${sectionName >= 0 && values[sectionName] ? ` — ${values[sectionName].trim()}` : ''}` : '', positionCode >= 0 && values[positionCode] ? `Cargo: ${values[positionCode].trim()}${positionName >= 0 && values[positionName] ? ` — ${values[positionName].trim()}` : ''}` : ''].filter(Boolean); rows.push({ employeeCode, fullName, email: address || null, groups: [...(groups < 0 ? [] : (values[groups] || '').split(';').map(item => item.trim()).filter(Boolean)), ...automaticGroups], row }); });
  return { rows, errors };
}
app.post('/employees/import-csv', { preHandler: requireAdmin }, async (request, reply) => {
  const file = await request.file();
  if (!file || !file.filename.toLowerCase().endsWith('.csv')) return reply.code(400).send({ message: 'Seleccione un archivo CSV.' });
  const { rows, errors } = parseImport((await file.toBuffer()).toString('utf8').replace(/^\uFEFF/, ''));
  if (!rows.length) return reply.code(400).send({ message: errors[0] || 'No hay filas válidas.', errors });
  // Hash temporary passwords before opening a database transaction. This prevents a large import
  // from holding row locks while bcrypt is working.
  const known = await pool.query('SELECT employee_code FROM employees WHERE employee_code = ANY($1::text[])', [rows.map(item => item.employeeCode)]);
  const knownCodes = new Set(known.rows.map(item => item.employee_code as string));
  const passwordHashes = new Map(await Promise.all(rows.filter(item => !knownCodes.has(item.employeeCode)).map(async item => [item.employeeCode, await bcrypt.hash(item.employeeCode, 10)] as [string, string])));
  const client = await pool.connect(); let created = 0; let updated = 0; const importErrors = [...errors];
  try {
    await client.query('BEGIN');
    for (const item of rows) {
      try {
        await client.query('SAVEPOINT import_row');
        const existing = await client.query('SELECT id FROM employees WHERE employee_code=$1', [item.employeeCode]);
        let employeeId: string;
        const isUpdate = !!existing.rowCount;
        if (isUpdate) { employeeId = existing.rows[0].id; await client.query('UPDATE employees SET full_name=$1, email=$2, active=true WHERE id=$3', [item.fullName, item.email, employeeId]); await client.query('DELETE FROM employee_groups WHERE employee_id=$1', [employeeId]); }
        else { const saved = await client.query('INSERT INTO employees (employee_code, full_name, email, password_hash, must_change_password) VALUES ($1,$2,$3,$4,true) RETURNING id', [item.employeeCode, item.fullName, item.email, passwordHashes.get(item.employeeCode)]); employeeId = saved.rows[0].id; }
        for (const groupName of item.groups) { const group = await client.query('INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id', [groupName]); await client.query('INSERT INTO employee_groups (employee_id, group_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [employeeId, group.rows[0].id]); }
        await client.query('RELEASE SAVEPOINT import_row'); if (isUpdate) updated++; else created++;
      } catch (error: unknown) { await client.query('ROLLBACK TO SAVEPOINT import_row'); importErrors.push(`Fila ${item.row}: ${(error as Error).message.includes('email') ? 'el correo ya pertenece a otro empleado.' : 'no se pudo importar.'}`); }
    }
    await client.query('COMMIT');
    return { created, updated, rejected: importErrors.length, errors: importErrors.slice(0, 50) };
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
});

app.post('/uploads/image', { preHandler: requireAdmin }, async (request, reply) => {
  const file = await request.file();
  if (!file || !file.mimetype.startsWith('image/')) return reply.code(400).send({ message: 'Seleccione una imagen válida' });
  await mkdir(uploadDir, { recursive: true });
  const safeName = `${randomUUID()}${extname(file.filename).toLowerCase()}`;
  await writeFile(join(uploadDir, safeName), await file.toBuffer());
  return { imageUrl: `/media/${safeName}` };
});
app.get('/media/:name', async (request, reply) => {
  const name = (request.params as { name: string }).name;
  if (!/^[a-f0-9-]+\.(png|jpe?g|webp|gif)$/i.test(name)) return reply.code(400).send();
  try {
    const image = await readFile(join(uploadDir, name));
    return reply.type(name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : name.endsWith('.gif') ? 'image/gif' : 'image/jpeg').send(image);
  } catch { return reply.code(404).send({ message: 'Imagen no encontrada' }); }
});

app.post('/notifications', { preHandler: requireAdmin }, async (request, reply) => {
  const input = request.body as { title: string; body: string; imageUrl?: string; requiresAcknowledgement: boolean; scheduledFor?: string; employeeIds?: string[]; groupIds?: string[] };
  if (!input.title?.trim() || !input.body?.trim()) return reply.code(400).send({ message: 'Título y mensaje son obligatorios' });
  const shouldSchedule = input.scheduledFor && new Date(input.scheduledFor) > new Date();
  const status = shouldSchedule ? 'SCHEDULED' : 'SENT';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(`INSERT INTO notifications (title,body,image_url,requires_acknowledgement,status,scheduled_for,created_by,sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN $5='SENT' THEN now() END) RETURNING *`, [input.title.trim(), input.body.trim(), input.imageUrl || null, !!input.requiresAcknowledgement, status, input.scheduledFor || null, (request.user as { email: string }).email]);
    const recipients = await client.query(`SELECT DISTINCT id FROM employees WHERE active AND (id = ANY($1::uuid[]) OR id IN (SELECT eg.employee_id FROM employee_groups eg WHERE eg.group_id = ANY($2::uuid[])))`, [input.employeeIds || [], input.groupIds || []]);
    for (const employee of recipients.rows) await client.query('INSERT INTO notification_recipients (notification_id, employee_id, delivered_at) VALUES ($1,$2,CASE WHEN $3=$4 THEN now() END)', [created.rows[0].id, employee.id, status, 'SENT']);
    await client.query('COMMIT');
    return reply.code(201).send({ ...created.rows[0], recipientCount: recipients.rowCount });
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
});

app.get('/notifications', { preHandler: requireAdmin }, async () => {
  const { rows } = await pool.query(`SELECT n.*, count(r.employee_id)::int AS recipients, count(r.read_at)::int AS reads, count(r.acknowledged_at)::int AS acknowledgements FROM notifications n LEFT JOIN notification_recipients r ON r.notification_id=n.id GROUP BY n.id ORDER BY n.created_at DESC`);
  return rows;
});

// Worker inbox: every query is constrained to the authenticated employee.
app.get('/me/notifications', { preHandler: app.authenticate }, async (request) => {
  const user = request.user as { employeeId: string };
  const { rows } = await pool.query(`SELECT n.id, n.title, n.body, n.image_url, n.requires_acknowledgement, n.sent_at, r.delivered_at, r.read_at, r.acknowledged_at
    FROM notification_recipients r JOIN notifications n ON n.id=r.notification_id
    WHERE r.employee_id=$1 AND n.status='SENT' ORDER BY n.sent_at DESC NULLS LAST`, [user.employeeId]);
  return rows;
});
app.post('/me/notifications/:id/read', { preHandler: app.authenticate }, async (request, reply) => {
  const user = request.user as { employeeId: string }; const id = (request.params as { id: string }).id;
  const result = await pool.query('UPDATE notification_recipients SET read_at=COALESCE(read_at,now()) WHERE notification_id=$1 AND employee_id=$2 RETURNING read_at', [id, user.employeeId]);
  return result.rowCount ? result.rows[0] : reply.code(404).send({ message: 'Aviso no encontrado.' });
});
app.post('/me/notifications/:id/acknowledge', { preHandler: app.authenticate }, async (request, reply) => {
  const user = request.user as { employeeId: string }; const id = (request.params as { id: string }).id;
  const result = await pool.query(`UPDATE notification_recipients r SET acknowledged_at=COALESCE(acknowledged_at,now()), read_at=COALESCE(read_at,now())
    FROM notifications n WHERE r.notification_id=n.id AND r.notification_id=$1 AND r.employee_id=$2 AND n.requires_acknowledgement=true RETURNING r.acknowledged_at`, [id, user.employeeId]);
  return result.rowCount ? result.rows[0] : reply.code(404).send({ message: 'Aviso no encontrado o no requiere confirmación.' });
});
app.post('/me/devices', { preHandler: app.authenticate }, async (request, reply) => {
  const { token, platform = 'android' } = request.body as { token: string; platform?: string };
  if (!token?.trim()) return reply.code(400).send({ message: 'El token del dispositivo es obligatorio.' });
  const user = request.user as { employeeId: string };
  await pool.query(`INSERT INTO device_tokens (employee_id, token, platform) VALUES ($1,$2,$3)
    ON CONFLICT (token) DO UPDATE SET employee_id=EXCLUDED.employee_id, platform=EXCLUDED.platform, updated_at=now()`, [user.employeeId, token, platform]);
  return reply.code(204).send();
});

// Delivery worker: external push provider (FCM/APNs) will be called here after tokens are added.
setInterval(async () => {
  await pool.query(`UPDATE notifications SET status='SENT', sent_at=now() WHERE status='SCHEDULED' AND scheduled_for <= now()`).catch(() => undefined);
  await pool.query(`UPDATE notification_recipients r SET delivered_at=now() FROM notifications n WHERE r.notification_id=n.id AND n.status='SENT' AND r.delivered_at IS NULL`).catch(() => undefined);
}, 30_000);

await initialize();
await app.listen({ port, host: '0.0.0.0' });
