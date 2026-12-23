// Thin dart:js_interop wrappers over the browser APIs push needs
// (Notification, ServiceWorker, PushManager). The typed package:web
// bindings don't cover requestPermission/subscribe ergonomics, so
// this file keeps ALL the JS glue in one place — the rest of the
// service stays pure Dart and unit-testable.
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';


@JS('Notification.requestPermission')
external JSPromise<JSString> _requestPermission();

/// Ask the user; resolves 'granted' | 'denied' | 'default'.
Future<String> requestPermission() =>
    _requestPermission().toDart.then((s) => s.toDart);

/// Current `Notification.permission` WITHOUT prompting.
/// Property access (not a call) — go through the Notification object.
@JS('Notification')
external JSObject get _notificationCtor;

String currentPermission() =>
    _notificationCtor.getProperty<JSString>('permission'.toJS).toDart;

/// `navigator.serviceWorker.ready` — untyped because the typed
/// package:web surface for PushManager ergonomics is awkward.
/// Properties (`serviceWorker`, `ready`) are read via getProperty: an
/// `@JS('a.b')` external *function* would compile to a CALL of b.
@JS('navigator')
external JSObject get _navigatorJs;

JSObject? _serviceWorker() =>
    _navigatorJs.getProperty<JSObject?>('serviceWorker'.toJS);

Future<JSObject> serviceWorkerReady() {
  final sw = _serviceWorker();
  if (sw == null) throw StateError('navigator.serviceWorker unavailable');
  return sw.getProperty<JSPromise<JSObject>>('ready'.toJS).toDart;
}

/// Whether `navigator.serviceWorker` exists (push-capable browsers
/// all expose PushManager on it).
bool swReadyAvailable() => _serviceWorker() != null;

// NOTE: leading-dot @JS names (e.g. `@JS('.pushManager.subscribe')`) are
// miscompiled by dart2js into `receiver[""]...` — use getProperty/callMethod
// from dart:js_interop_unsafe for all member calls below.

/// `registration.pushManager.subscribe(options)` → subscription|null.
Future<JSObject?> pushSubscribe(
  JSObject registration, {
  required Uint8List applicationServerKey,
}) {
  final options = JSObject();
  options.setProperty('userVisibleOnly'.toJS, true.toJS);
  options.setProperty('applicationServerKey'.toJS, applicationServerKey.toJS);
  final pm = registration.getProperty<JSObject>('pushManager'.toJS);
  return pm
      .callMethod<JSPromise<JSObject?>>('subscribe'.toJS, options)
      .toDart;
}

/// `registration.pushManager.getSubscription()` → existing|null.
Future<JSObject?> pushGetSubscription(JSObject registration) {
  final pm = registration.getProperty<JSObject>('pushManager'.toJS);
  return pm.callMethod<JSPromise<JSObject?>>('getSubscription'.toJS).toDart;
}

/// `subscription.endpoint` — push service URL.
String endpoint(JSObject subscription) =>
    subscription.getProperty<JSString>('endpoint'.toJS).toDart;

/// `subscription.getKey(name)` → ArrayBuffer|null.
JSArrayBuffer? _getKey(JSObject subscription, String name) =>
    subscription.callMethod<JSArrayBuffer?>('getKey'.toJS, name.toJS);

/// `subscription.unsubscribe()` → bool promise.
Future<bool> pushUnsubscribe(JSObject subscription) async =>
    subscription
        .callMethod<JSPromise<JSBoolean>>('unsubscribe'.toJS)
        .toDart
        .then((b) => b.toDart);

/// b64url encode raw bytes (url-safe alphabet, unpadded) — used for
/// subscription keys before PUT /push/subscribe.
String b64urlBytes(List<int> bytes) {
  const chars =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  final out = StringBuffer();
  for (var i = 0; i < bytes.length; i += 3) {
    final b0 = bytes[i];
    final b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    final b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out.write(chars[b0 >> 2]);
    out.write(chars[((b0 & 0x03) << 4) | (b1 >> 4)]);
    if (i + 1 < bytes.length) {
      out.write(chars[((b1 & 0x0F) << 2) | (b2 >> 6)]);
    }
    if (i + 2 < bytes.length) out.write(chars[b2 & 0x3F]);
  }
  return out.toString();
}

/// `subscription.getKey('p256dh'|'auth')` → b64url string, or null.
String? subscriptionKey(JSObject subscription, String name) {
  final buf = _getKey(subscription, name);
  if (buf == null) return null;
  return b64urlBytes(Uint8List.view(buf.toDart));
}

/// `subscription.options.applicationServerKey` → raw bytes, or null
/// when absent (used to detect a rotated VAPID key).
Uint8List? subscriptionServerKey(JSObject subscription) {
  final options = subscription.getProperty<JSObject?>('options'.toJS);
  if (options == null) return null;
  final buf =
      options.getProperty<JSArrayBuffer?>('applicationServerKey'.toJS);
  if (buf == null) return null;
  return Uint8List.view(buf.toDart);
}

/// `console.warn` — used by the PWA push self-heal path so restore
/// outcomes are visible in the browser console.
@JS('console')
external JSObject get _consoleJs;

void warn(String message) =>
    _consoleJs.callMethod('warn'.toJS, message.toJS);
