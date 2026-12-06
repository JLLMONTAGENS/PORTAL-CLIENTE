import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';

const apiBaseUrl = String.fromEnvironment(
  'API_BASE_URL',
  defaultValue: 'https://www.jllmontagens.com.br',
);
const vercelProtectionBypass = String.fromEnvironment(
  'VERCEL_PROTECTION_BYPASS',
);

Uri buildAdminUri() {
  final parameters = <String, String>{'app': '1'};
  if (vercelProtectionBypass.isNotEmpty) {
    parameters['x-vercel-protection-bypass'] = vercelProtectionBypass;
    parameters['x-vercel-set-bypass-cookie'] = 'true';
  }
  return Uri.parse('$apiBaseUrl/admin/').replace(queryParameters: parameters);
}

@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  try {
    await Firebase.initializeApp();
  } catch (_) {
    // A compilação continua utilizável sem Firebase até a configuração oficial.
  }
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  try {
    await Firebase.initializeApp();
  } catch (_) {
    // O portal permanece acessível mesmo se o push estiver indisponível.
  }
  FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
  runApp(const JllAtendimentoApp());
}

class JllAtendimentoApp extends StatelessWidget {
  const JllAtendimentoApp({super.key});

  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: 'JLL Atendimento',
    theme: ThemeData(
      colorScheme: ColorScheme.fromSeed(
        seedColor: const Color(0xFF1A2B4C),
        primary: const Color(0xFF1A2B4C),
        secondary: const Color(0xFFE67E22),
      ),
      useMaterial3: true,
    ),
    home: const AtendimentoWebView(),
  );
}

class AtendimentoWebView extends StatefulWidget {
  const AtendimentoWebView({super.key});

  @override
  State<AtendimentoWebView> createState() => _AtendimentoWebViewState();
}

enum _AttachmentSource { camera, gallery }

class _AtendimentoWebViewState extends State<AtendimentoWebView> {
  late final WebViewController controller;
  String? pushToken;
  String? deviceId;
  int progress = 0;
  String? loadError;
  bool _handlingBack = false;
  bool _pageReady = false;
  Map<String, dynamic>? _pendingNotificationData;
  final ImagePicker _imagePicker = ImagePicker();

  @override
  void initState() {
    super.initState();
    controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFFF3F6F9))
      ..addJavaScriptChannel(
        'JllNativeAttachment',
        onMessageReceived: _handleNativeAttachment,
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (value) => setState(() => progress = value),
          onPageFinished: (_) async {
            _pageReady = true;
            await _publishPushToken();
            await _flushNotificationTarget();
          },
          onWebResourceError: (error) {
            if (error.isForMainFrame == true) {
              setState(
                () => loadError = 'Não foi possível conectar à homologação.',
              );
            }
          },
          onNavigationRequest: (request) async {
            final uri = Uri.tryParse(request.url);
            if (uri != null &&
                (_isExternalPayment(uri.host) ||
                    (uri.scheme == 'https' && uri.host == 'wa.me'))) {
              await launchUrl(uri, mode: LaunchMode.externalApplication);
              return NavigationDecision.prevent;
            }
            return NavigationDecision.navigate;
          },
        ),
      )
      ..loadRequest(
        buildAdminUri(),
        headers: vercelProtectionBypass.isEmpty
            ? const {}
            : {'x-vercel-protection-bypass': vercelProtectionBypass},
      );
    final platformController = controller.platform;
    if (platformController is AndroidWebViewController) {
      unawaited(platformController.setOnShowFileSelector(_selectAndroidFiles));
    }
    _initializePush();
  }

  Future<List<String>> _selectAndroidFiles(FileSelectorParams params) async {
    final source = await _chooseAttachmentSource();
    if (source == null) return const [];
    if (source == _AttachmentSource.camera) {
      final file = await _pickImage(source);
      return file == null ? const [] : [Uri.file(file.path).toString()];
    }
    if (params.mode == FileSelectorMode.openMultiple) {
      final files = await _imagePicker.pickMultiImage(
        imageQuality: 78,
        maxWidth: 1800,
      );
      return files.map((file) => Uri.file(file.path).toString()).toList();
    }
    final file = await _pickImage(source);
    return file == null ? const [] : [Uri.file(file.path).toString()];
  }

  Future<_AttachmentSource?> _chooseAttachmentSource() async {
    if (!mounted) return null;
    final source = await showModalBottomSheet<_AttachmentSource>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        child: Wrap(
          children: [
            ListTile(
              leading: const Icon(Icons.photo_camera_outlined),
              title: const Text('Tirar foto'),
              subtitle: const Text('Usar a câmera do aparelho'),
              onTap: () => Navigator.pop(context, _AttachmentSource.camera),
            ),
            ListTile(
              leading: const Icon(Icons.photo_library_outlined),
              title: const Text('Escolher da galeria'),
              subtitle: const Text('Selecionar uma imagem já salva'),
              onTap: () => Navigator.pop(context, _AttachmentSource.gallery),
            ),
          ],
        ),
      ),
    );
    return source;
  }

  Future<XFile?> _pickImage(_AttachmentSource source) => _imagePicker.pickImage(
    source: source == _AttachmentSource.camera
        ? ImageSource.camera
        : ImageSource.gallery,
    imageQuality: 78,
    maxWidth: 1800,
  );

  Future<void> _handleNativeAttachment(JavaScriptMessage message) async {
    try {
      final request = jsonDecode(message.message) as Map<String, dynamic>;
      final inputId = (request['inputId'] ?? '').toString();
      if (inputId.isEmpty) return;
      final source = await _chooseAttachmentSource();
      if (source == null) return;
      final file = await _pickImage(source);
      if (file == null) return;
      final bytes = await file.readAsBytes();
      final lowerName = file.name.toLowerCase();
      final mimeType =
          file.mimeType ??
          (lowerName.endsWith('.png')
              ? 'image/png'
              : lowerName.endsWith('.webp')
              ? 'image/webp'
              : 'image/jpeg');
      final payload = jsonEncode({
        'inputId': inputId,
        'fileName': file.name,
        'mimeType': mimeType,
        'data': base64Encode(bytes),
      });
      await controller.runJavaScript(
        'window.jllReceiveNativeAttachment && '
        'window.jllReceiveNativeAttachment($payload);',
      );
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Não foi possível abrir ou anexar esta imagem.'),
        ),
      );
    }
  }

  bool _isExternalPayment(String host) => [
    'mercadopago.com',
    'mercadopago.com.br',
    'pagseguro.com.br',
    'pagbank.com.br',
    'userede.com.br',
  ].any((domain) => host == domain || host.endsWith('.$domain'));

  Future<void> _initializePush() async {
    try {
      if (Firebase.apps.isEmpty) {
        await Firebase.initializeApp();
      }
      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission(alert: true, badge: true, sound: true);
      final preferences = await SharedPreferences.getInstance();
      deviceId = preferences.getString('device_id');
      if (deviceId == null) {
        deviceId =
            '${Platform.operatingSystem}-${DateTime.now().microsecondsSinceEpoch}';
        await preferences.setString('device_id', deviceId!);
      }
      final firstRegistration = messaging.onRegistered.first.timeout(
        const Duration(seconds: 15),
      );
      messaging.onRegistered.listen((token) {
        pushToken = token;
        _publishPushToken();
      });
      await messaging.register();
      String? initialToken;
      try {
        initialToken = await firstRegistration;
      } catch (_) {
        // Recupera instalações já registradas antes de o listener ser criado.
        // ignore: deprecated_member_use
        initialToken = await messaging.getToken();
      }
      if (initialToken != null && initialToken.isNotEmpty) {
        pushToken = initialToken;
        await _publishPushToken();
      }
      FirebaseMessaging.onMessage.listen((message) {
        if (!mounted) return;
        final notification = message.notification;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              notification?.body ?? 'Há uma atualização no atendimento.',
            ),
            action: SnackBarAction(
              label: 'Abrir',
              onPressed: () => _openNotificationTarget(message.data),
            ),
          ),
        );
      });
      FirebaseMessaging.onMessageOpenedApp.listen(
        (message) => _openNotificationTarget(message.data),
      );
      final initialMessage = await messaging.getInitialMessage();
      if (initialMessage != null) {
        await _openNotificationTarget(initialMessage.data);
      }
    } catch (_) {
      // O app funciona normalmente; o push será ativado após a configuração Firebase.
    }
  }

  Future<void> _openNotificationTarget(Map<String, dynamic> data) async {
    if (data.isEmpty) return;
    _pendingNotificationData = Map<String, dynamic>.from(data);
    await _flushNotificationTarget();
  }

  Future<void> _flushNotificationTarget() async {
    final data = _pendingNotificationData;
    if (!_pageReady || data == null) return;
    final payload = jsonEncode(data);
    try {
      await controller.runJavaScript(
        "window.dispatchEvent(new CustomEvent('jll-open-notification',{detail:$payload}));",
      );
      _pendingNotificationData = null;
    } catch (_) {
      // Mantém o destino pendente até a página administrativa terminar de abrir.
    }
  }

  Future<void> _publishPushToken() async {
    if (pushToken == null || deviceId == null) return;
    final payload = jsonEncode({
      'plataforma': Platform.isIOS ? 'IOS' : 'ANDROID',
      'pushToken': pushToken,
      'identificadorDispositivo': deviceId,
    });
    try {
      await controller.runJavaScript(
        "window.dispatchEvent(new CustomEvent('jll-push-token',{detail:$payload}));",
      );
    } catch (_) {
      // onPageFinished tentará publicar novamente quando a página estiver pronta.
    }
  }

  Future<void> _handleBack() async {
    if (_handlingBack) return;
    _handlingBack = true;
    try {
      var handled = false;
      try {
        final result = await controller.runJavaScriptReturningResult(
          "JSON.stringify(Boolean(window.jllHandleAndroidBack && window.jllHandleAndroidBack()))",
        );
        handled = result.toString().replaceAll('"', '') == 'true';
      } catch (_) {
        // Sem navegação interna disponível, o próximo passo é fechar o aplicativo.
      }
      if (!handled) await SystemNavigator.pop();
    } finally {
      _handlingBack = false;
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: false,
    onPopInvokedWithResult: (didPop, _) async {
      if (!didPop) await _handleBack();
    },
    child: Scaffold(
      backgroundColor: const Color(0xFFF3F6F9),
      body: SafeArea(
        child: Stack(
          children: [
            WebViewWidget(controller: controller),
            if (progress < 100)
              LinearProgressIndicator(
                value: progress / 100,
                color: const Color(0xFFE67E22),
              ),
            if (loadError != null)
              Center(
                child: Card(
                  margin: const EdgeInsets.all(24),
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(
                          Icons.cloud_off,
                          size: 42,
                          color: Color(0xFFE67E22),
                        ),
                        const SizedBox(height: 12),
                        Text(loadError!, textAlign: TextAlign.center),
                        const SizedBox(height: 16),
                        FilledButton(
                          onPressed: () {
                            setState(() => loadError = null);
                            controller.loadRequest(buildAdminUri());
                          },
                          child: const Text('Tentar novamente'),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    ),
  );
}
