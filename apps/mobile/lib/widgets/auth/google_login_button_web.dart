import 'dart:js_interop';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:motorcycle_clothing/l10n/app_localizations.dart';
import 'package:motorcycle_clothing/services/api_client.dart';
import 'package:motorcycle_clothing/services/auth_errors.dart';
import 'package:motorcycle_clothing/state/auth_state.dart';

@JS('ridewearGoogleMount')
external void _mountGoogle(JSObject element, JSString clientId, JSString nonce,
    JSFunction onCredential, JSFunction onError);

class GoogleLoginButton extends StatefulWidget {
  const GoogleLoginButton({super.key, this.enabled = true, this.link = false, this.onLinked});
  final bool enabled;
  final bool link;
  final VoidCallback? onLinked;
  @override
  State<GoogleLoginButton> createState() => _GoogleLoginButtonState();
}

class _GoogleLoginButtonState extends State<GoogleLoginButton> {
  late Future<Map<String, dynamic>> _start;
  bool _busy = false;
  String? _error;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    _start = context.read<ApiClient>().post(widget.link ? '/auth/google/link/start' : '/auth/google/start', {}, auth: widget.link);
  }

  void _retry() {
    setState(() {
      _generation++;
      _error = null;
      _start = context.read<ApiClient>().post(widget.link ? '/auth/google/link/start' : '/auth/google/start', {}, auth: widget.link);
    });
  }

  Future<void> _signIn(String credential, String state) async {
    if (!mounted || _busy || !widget.enabled) return;
    setState(() { _busy = true; _error = null; });
    try {
      var response = await context.read<ApiClient>().post(widget.link ? '/auth/google/link' : '/auth/google', {
        'idToken': credential, 'state': state,
      }, auth: widget.link);
      if (!mounted) return;
      if (response['requiresPasswordConfirmation'] == true) {
        final nb = Localizations.localeOf(context).languageCode == 'nb' ||
            Localizations.localeOf(context).languageCode == 'no';
        String password = '';
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (dialogContext) => AlertDialog(
            title: Text(nb ? 'Bekreft eksisterende konto' : 'Confirm existing account'),
            content: Column(mainAxisSize: MainAxisSize.min, children: [
              Text(nb
                  ? 'Du har allerede en RideWear-konto. Bekreft passordet én gang for å bruke Google fremover.'
                  : 'You already have a RideWear account. Confirm your password once to use Google from now on.'),
              TextField(
                obscureText: true,
                autofocus: true,
                onChanged: (value) => password = value,
                decoration: InputDecoration(labelText: nb ? 'RideWear-passord' : 'RideWear password'),
                onSubmitted: (_) => Navigator.pop(dialogContext, true),
              ),
            ]),
            actions: [
              TextButton(onPressed: () => Navigator.pop(dialogContext, false),
                  child: Text(nb ? 'Avbryt' : 'Cancel')),
              FilledButton(onPressed: () => Navigator.pop(dialogContext, true),
                  child: Text(nb ? 'Fortsett med Google' : 'Continue with Google')),
            ],
          ),
        );
        if (!mounted || confirmed != true) return;
        response = await context.read<ApiClient>().post('/auth/google', {
          'idToken': credential, 'state': state, 'existingPassword': password,
        });
        if (!mounted) return;
      }
      if (widget.link) {
        widget.onLinked?.call();
      } else {
        await context.read<AuthState>().acceptAuthResponse(response);
      }
    } catch (e) {
      if (mounted) setState(() => _error = localizeAuthError(e, AppLocalizations.of(context)));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return FutureBuilder<Map<String, dynamic>>(
      future: _start,
      builder: (context, snapshot) {
        if (snapshot.hasError) return Column(children: [
          Text(l10n.errorGeneric),
          TextButton(onPressed: _retry, child: Text(l10n.commonRetry)),
        ]);
        if (!snapshot.hasData) return const SizedBox(height: 48,
            child: Center(child: CircularProgressIndicator()));
        final data = snapshot.data!;
        return Column(children: [
          IgnorePointer(
            ignoring: _busy || !widget.enabled,
            child: SizedBox(height: 48, child: HtmlElementView.fromTagName(
              key: ValueKey(_generation),
              tagName: 'div',
              onElementCreated: (element) {
                _mountGoogle(element as JSObject,
                  (data['clientId'] as String).toJS,
                  (data['nonce'] as String).toJS,
                  ((JSString credential) { _signIn(credential.toDart, data['state'] as String); }).toJS,
                  (() { if (mounted) setState(() => _error = l10n.errorGeneric); }).toJS,
                );
              },
            )),
          ),
          if (_busy) const LinearProgressIndicator(),
          if (_error != null) ...[
            Text(_error!, style: const TextStyle(color: Colors.red)),
            TextButton(onPressed: _busy ? null : _retry, child: Text(l10n.commonRetry)),
          ],
        ]);
      },
    );
  }
}
