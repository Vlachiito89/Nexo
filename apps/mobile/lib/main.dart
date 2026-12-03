import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';

const apiUrl = String.fromEnvironment('API_URL', defaultValue: 'http://10.0.2.2:3001');
Future<void> main() async { WidgetsFlutterBinding.ensureInitialized(); await Firebase.initializeApp(); runApp(const NotificationHub()); }

class NotificationHub extends StatelessWidget {
  const NotificationHub({super.key});
  @override Widget build(BuildContext context) => MaterialApp(title: 'Avisos', theme: ThemeData(colorSchemeSeed: const Color(0xff3659d9), useMaterial3: true), home: const Gate());
}
class Gate extends StatefulWidget { const Gate({super.key}); @override State<Gate> createState() => _GateState(); }
class _GateState extends State<Gate> {
  String? token;
  @override void initState() { super.initState(); SharedPreferences.getInstance().then((p) => setState(() => token = p.getString('token'))); }
  Future<void> signedIn(String value) async { final p = await SharedPreferences.getInstance(); await p.setString('token', value); await registerDevice(value); setState(() => token = value); }
  @override Widget build(BuildContext context) => token == null ? Login(onAuthenticated: (value, mustChange) { if (mustChange) { Navigator.of(context).push(MaterialPageRoute(builder: (_) => ChangePassword(token: value, onDone: () => signedIn(value)))); } else { signedIn(value); } }) : Inbox(token: token!);
}
Future<void> registerDevice(String authToken) async {
  try {
    await FirebaseMessaging.instance.requestPermission();
    final deviceToken = await FirebaseMessaging.instance.getToken();
    if (deviceToken != null) await http.post(Uri.parse('$apiUrl/me/devices'), headers: {'Content-Type':'application/json','Authorization':'Bearer $authToken'}, body: jsonEncode({'token':deviceToken,'platform':'android'}));
    FirebaseMessaging.instance.onTokenRefresh.listen((nextToken) => http.post(Uri.parse('$apiUrl/me/devices'), headers: {'Content-Type':'application/json','Authorization':'Bearer $authToken'}, body: jsonEncode({'token':nextToken,'platform':'android'})));
  } catch (_) { /* A failed push registration must not prevent the employee from seeing notices. */ }
}
class Login extends StatefulWidget { final void Function(String token, bool mustChange) onAuthenticated; const Login({super.key, required this.onAuthenticated}); @override State<Login> createState() => _LoginState(); }
class _LoginState extends State<Login> {
  final identifier = TextEditingController(); final password = TextEditingController(); String? error; bool loading = false;
  Future<void> login() async { setState(() { loading = true; error = null; }); try { final r = await http.post(Uri.parse('$apiUrl/auth/login'), headers: {'Content-Type':'application/json'}, body: jsonEncode({'identifier':identifier.text.trim(),'password':password.text})); if (r.statusCode != 200) throw Exception(); final data = jsonDecode(r.body); widget.onAuthenticated(data['token'], data['mustChangePassword'] == true); } catch (_) { setState(() => error = 'No fue posible iniciar sesión'); } finally { if (mounted) setState(() => loading = false); } }
  @override Widget build(BuildContext c) => Scaffold(body: Center(child: Padding(padding: const EdgeInsets.all(24), child: Column(mainAxisSize: MainAxisSize.min, children: [const Text('Centro de avisos', style: TextStyle(fontSize:28,fontWeight:FontWeight.bold)), TextField(controller:identifier, keyboardType:TextInputType.number, decoration:const InputDecoration(labelText:'Cédula')), TextField(controller:password, obscureText:true, decoration:const InputDecoration(labelText:'Contraseña')), const SizedBox(height:16), FilledButton(onPressed:loading?null:login, child:Text(loading?'Ingresando...':'Entrar')), if(error != null) Text(error!,style:const TextStyle(color:Colors.red))]))));
}
class ChangePassword extends StatefulWidget { final String token; final VoidCallback onDone; const ChangePassword({super.key, required this.token, required this.onDone}); @override State<ChangePassword> createState() => _ChangePasswordState(); }
class _ChangePasswordState extends State<ChangePassword> {
  final current = TextEditingController(); final next = TextEditingController(); final confirm = TextEditingController(); String? error; bool loading = false;
  Future<void> save() async { if (next.text.length < 10) { setState(() => error = 'La nueva contraseña debe tener mínimo 10 caracteres.'); return; } if (next.text != confirm.text) { setState(() => error = 'Las contraseñas no coinciden.'); return; } setState(() { loading = true; error = null; }); try { final r = await http.post(Uri.parse('$apiUrl/auth/change-password'), headers:{'Content-Type':'application/json','Authorization':'Bearer ${widget.token}'},body:jsonEncode({'currentPassword':current.text,'newPassword':next.text})); if(r.statusCode != 204) throw Exception((jsonDecode(r.body)['message'])); widget.onDone(); if(mounted) Navigator.of(context).pop(); } catch (_) { setState(() => error='No fue posible cambiar la contraseña. Verifique la actual.'); } finally { if(mounted) setState(()=>loading=false); } }
  @override Widget build(BuildContext c) => Scaffold(appBar:AppBar(title:const Text('Cambiar contraseña')),body:Padding(padding:const EdgeInsets.all(24),child:Column(crossAxisAlignment:CrossAxisAlignment.stretch,children:[const Text('Por seguridad debe cambiar su contraseña temporal antes de continuar.'),TextField(controller:current,obscureText:true,decoration:const InputDecoration(labelText:'Contraseña temporal')),TextField(controller:next,obscureText:true,decoration:const InputDecoration(labelText:'Nueva contraseña')),TextField(controller:confirm,obscureText:true,decoration:const InputDecoration(labelText:'Confirmar contraseña')),const SizedBox(height:20),FilledButton(onPressed:loading?null:save,child:Text(loading?'Guardando...':'Guardar contraseña')),if(error!=null)Padding(padding:const EdgeInsets.only(top:12),child:Text(error!,style:const TextStyle(color:Colors.red)))])));
}
class Inbox extends StatefulWidget { final String token; const Inbox({super.key,required this.token}); @override State<Inbox> createState() => _InboxState(); }
class _InboxState extends State<Inbox> {
  List notices = []; @override void initState(){super.initState(); load();}
  Future<void> load() async { final r=await http.get(Uri.parse('$apiUrl/me/notifications'),headers:{'Authorization':'Bearer ${widget.token}'}); if(r.statusCode==200&&mounted)setState(()=>notices=jsonDecode(r.body)); }
  Future<void> confirm(dynamic notice) async { await http.post(Uri.parse('$apiUrl/me/notifications/${notice['id']}/acknowledge'),headers:{'Authorization':'Bearer ${widget.token}'}); load(); }
  @override Widget build(BuildContext c)=>Scaffold(appBar:AppBar(title:const Text('Mis avisos')),body:RefreshIndicator(onRefresh:load,child:ListView(children:notices.map<Widget>((n)=>Card(child:ListTile(onTap:()=>http.post(Uri.parse('$apiUrl/me/notifications/${n['id']}/read'),headers:{'Authorization':'Bearer ${widget.token}'}),title:Text(n['title']),subtitle:Text(n['body']),trailing:n['requires_acknowledgement']==true&&n['acknowledged_at']==null?TextButton(onPressed:()=>confirm(n),child:const Text('Confirmar')):null))).toList())));
}
