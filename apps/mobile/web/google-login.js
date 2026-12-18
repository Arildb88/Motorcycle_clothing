// Only loaded on the login screen when a real server client ID is configured.
(() => {
  let loading;
  function load() {
    if (window.google?.accounts?.id) return Promise.resolve();
    if (!loading) {
      loading = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        const timer = setTimeout(() => reject(new Error('Google load timeout')), 15000);
        script.onload = () => { clearTimeout(timer); resolve(); };
        script.onerror = () => { clearTimeout(timer); reject(new Error('Google unavailable')); };
        document.head.appendChild(script);
      });
    }
    return loading;
  }
  window.ridewearGoogleMount = (element, clientId, nonce, onCredential, onError) => {
    load().then(() => {
      if (!element.isConnected) {
        requestAnimationFrame(() => mount(element, clientId, nonce, onCredential, onError));
      } else {
        mount(element, clientId, nonce, onCredential, onError);
      }
    }).catch(() => onError());
  };
  function mount(element, clientId, nonce, onCredential, onError) {
    if (!element.isConnected) return;
    try {
      google.accounts.id.initialize({
        client_id: clientId, nonce, auto_select: false,
        callback: response => {
          if (typeof response.credential === 'string') onCredential(response.credential);
          else onError();
        },
      });
      google.accounts.id.renderButton(element, {
        type: 'standard', theme: 'outline', size: 'large', text: 'signin_with',
      });
    } catch { onError(); }
  }
})();
