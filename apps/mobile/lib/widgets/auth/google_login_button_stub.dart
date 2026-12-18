import 'package:flutter/widgets.dart';

// Google browser sign-in is only exposed on web in this change.
class GoogleLoginButton extends StatelessWidget {
  const GoogleLoginButton({super.key, this.enabled = true, this.link = false, this.onLinked});
  final bool enabled;
  final bool link;
  final VoidCallback? onLinked;
  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
