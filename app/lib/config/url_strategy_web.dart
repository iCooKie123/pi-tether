import 'package:flutter_web_plugins/url_strategy.dart';

/// Switch the web URL strategy from hash (`/#/chat`) to path (`/chat`)
/// so deep links opened by the push service worker (`client.navigate
/// ('/chat')`) reach the router as the initial route instead of being
/// dropped as document path with an empty hash.
void installPathUrlStrategy() => usePathUrlStrategy();
