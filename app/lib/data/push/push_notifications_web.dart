import 'dart:convert';
import 'dart:js_interop';

import 'package:web/web.dart' as web;

import 'package:app/data/push/push_notifications.dart';
import 'package:app/data/push/push_prefs_store.dart';
import 'package:app/data/push/push_state.dart';
import 'package:app/data/push/url_base64.dart';

import 'push_web_js.dart' as js;

/// Real web implementation. Only compiled on web — the conditional
/// import in `push_notifications.dart` picks `push_web_factory.dart`
/// (which builds this) there, and the stub elsewhere.
class PushNotificationsWeb implements PushNotifications {
  /// Resolves the effective relay URL (override > page origin).
  final String Function() relayBase;

  /// Resolves the Owner pubkey exactly as the WS hello sends it
  /// (standard base64 of the Ed25519 public key bytes).
  final Future<String?> Function() ownerPeerId;

  /// Relay-side registration (PUT/DELETE /push/*) — injected so unit
  /// tests can fake the HTTP layer.
  final Future<bool> Function(String peerId, String endpoint,
          String p256dh, String auth)
      putSubscribe;
  final Future<bool> Function(String endpoint) deleteSubscribe;

  /// Fetch wrapper for GET /push/vapid — real impl hits the network
  /// via package:web fetch; tests inject a fake.
  final Future<String?> Function(String url) fetchText;

  /// Persistence handle — injectable for tests.
  final PushPrefsStore _prefs;

  PushNotificationsWeb({
    required this.relayBase,
    required this.ownerPeerId,
    required this.putSubscribe,
    required this.deleteSubscribe,
    Future<String?> Function(String url)? fetchText,
    PushPrefsStore? prefs,
  })  : fetchText = fetchText ?? _defaultFetchText,
        _prefs = prefs ?? PushPrefsStore();

  static Future<String?> _defaultFetchText(String url) async {
    final response = await web.window.fetch(url.toJS).toDart;
    if (!response.ok) return null;
    // text() is JSPromise<JSString> — map JSString → String explicitly.
    return response.text().toDart.then((js) => js.toDart);
  }

  PushState _state = PushState.disabled;
  String? _lastError;

  @override
  PushState get state => _state;

  /// Last failure reason (for the JS hook + debugging). Null after a
  /// successful enable/disable.
  @override
  String? get lastError => _lastError;

  bool get _pushSupported => js.swReadyAvailable();

  @override
  Future<void> enable() async {
    if (!_pushSupported) {
      _state = PushState.unsupported;
      return;
    }
    try {
      // 1. Permission first — no point fetching the VAPID key if the
      //    user hasn't granted it.
      final permission = await js.requestPermission();
      if (permission != 'granted') {
        _state = PushState.denied;
        _lastError = permission;
        return;
      }

      // 2. VAPID public key from the relay.
      final pubkey = await _fetchVapidPublicKey();
      if (pubkey == null) {
        _state = PushState.disabled;
        _lastError = 'relay /push/vapid unavailable';
        return;
      }

      // 3. Subscribe via PushManager.
      final registration = await js.serviceWorkerReady();
      final subscription = await js.pushSubscribe(
        registration,
        applicationServerKey: urlBase64ToUint8Array(pubkey),
      );
      if (subscription == null) {
        _state = PushState.disabled;
        _lastError = 'PushManager.subscribe returned no subscription';
        return;
      }

      // 4. Tell the relay who this endpoint belongs to.
      final peerId = await ownerPeerId();
      if (peerId == null) {
        _state = PushState.disabled;
        _lastError = 'owner identity not loaded';
        return;
      }
      final p256dh = js.subscriptionKey(subscription, 'p256dh');
      final auth = js.subscriptionKey(subscription, 'auth');
      if (p256dh == null || auth == null) {
        _state = PushState.disabled;
        _lastError = 'subscription keys missing';
        return;
      }
      final ok = await putSubscribe(
        peerId,
        js.endpoint(subscription),
        p256dh,
        auth,
      );
      if (!ok) {
        _state = PushState.disabled;
        _lastError = 'relay PUT /push/subscribe failed';
        return;
      }

      await _prefs.setEndpoint(js.endpoint(subscription));
      _lastError = null;
      _state = PushState.subscribed;
    } catch (e) {
      _state = PushState.disabled;
      _lastError = '$e';
    }
  }

  @override
  Future<void> disable() async {
    try {
      final endpoint = await _prefs.readEndpoint();
      if (endpoint != null && _pushSupported) {
        final registration = await js.serviceWorkerReady();
        final subscription = await js.pushGetSubscription(registration);
        if (subscription != null &&
            js.endpoint(subscription) == endpoint) {
          await js.pushUnsubscribe(subscription);
        }
        await deleteSubscribe(endpoint);
      }
      await _prefs.clearEndpoint();
      _lastError = null;
      _state = PushState.disabled;
    } catch (e) {
      _lastError = '$e';
    }
  }

  @override
  Future<void> restoreIfEnabled() async {
    try {
      final endpoint = await _prefs.readEndpoint();
      if (endpoint == null) return;
      if (!_pushSupported) {
        _state = PushState.unsupported;
        return;
      }
      // Permission may have been revoked between launches — check
      // without prompting.
      if (js.currentPermission() != 'granted') {
        await _prefs.clearEndpoint();
        _state = PushState.denied;
        return;
      }
      final registration = await js.serviceWorkerReady();
      final subscription = await js.pushGetSubscription(registration);
      final pubkey = await _fetchVapidPublicKey();
      final rotated = subscription != null &&
          pubkey != null &&
          !_bytesEqual(
              js.subscriptionServerKey(subscription),
              urlBase64ToUint8Array(pubkey),
          );
      if (subscription == null || rotated) {
        // Subscription gone (site storage cleared) or bound to a stale
        // VAPID key — the relay row is dead too. Self-heal with a fresh
        // subscribe (enable flow; permission is already granted so
        // requestPermission resolves without prompting) instead of
        // degrading to disabled.
        js.warn('push restore: subscription missing or VAPID key rotated — re-subscribing');
        await enable();
        js.warn('push restore: outcome ${_lastError ?? 'ok'} (${_state.name})');
        return;
      }
      // Already subscribed locally; re-PUT so the relay mapping is
      // fresh (endpoints survive browser restarts, relay rows may not).
      final peerId = await ownerPeerId();
      final p256dh = js.subscriptionKey(subscription, 'p256dh');
      final auth = js.subscriptionKey(subscription, 'auth');
      if (peerId == null || p256dh == null || auth == null) {
        _state = PushState.disabled;
        return;
      }
      final ok = await putSubscribe(
        peerId,
        js.endpoint(subscription),
        p256dh,
        auth,
      );
      _state = ok ? PushState.subscribed : PushState.disabled;
    } catch (_) {
      // Best-effort per contract — never throw at boot.
      _state = PushState.disabled;
    }
  }

  Future<String?> _fetchVapidPublicKey() async {
    try {
      final base = relayBase();
      final trimmed =
          base.endsWith('/') ? base.substring(0, base.length - 1) : base;
      final text = await fetchText('$trimmed/push/vapid');
      if (text == null) return null;
      final decoded = jsonDecode(text);
      if (decoded is Map<String, Object?>) {
        final pubkey = decoded['pubkey'];
        if (pubkey is String && pubkey.isNotEmpty) return pubkey;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  void dispose() {}
}

bool _bytesEqual(List<int>? a, List<int>? b) {
  if (a == null || b == null) return false;
  if (a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    if (a[i] != b[i]) return false;
  }
  return true;
}
