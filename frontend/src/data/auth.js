let configPromise;
let clientPromise;

async function loadConfiguration() {
  if (!configPromise) {
    configPromise = fetch('/auth-config.json', { cache: 'no-store' }).then(async (response) => {
      if (!response.ok) throw new Error('Authentication configuration is unavailable.');
      return response.json();
    });
  }
  return configPromise;
}

async function getClient(config) {
  if (!clientPromise) {
    clientPromise = (async () => {
      if (!window.msal?.PublicClientApplication) {
        await new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = 'https://alcdn.msauth.net/browser/3.28.1/js/msal-browser.min.js';
          script.onload = resolve;
          script.onerror = () => reject(new Error('Microsoft sign-in could not be loaded. Check the network and refresh.'));
          document.head.append(script);
        });
      }
      if (!window.msal?.PublicClientApplication) {
        throw new Error('Microsoft sign-in could not be loaded. Check the network and refresh.');
      }
      const client = new window.msal.PublicClientApplication({
        auth: {
          clientId: config.spaClientId,
          authority: `https://login.microsoftonline.com/${config.tenantId}`,
          redirectUri: window.location.origin,
        },
        cache: { cacheLocation: 'sessionStorage' },
      });
      await client.initialize();
      const redirect = await client.handleRedirectPromise();
      if (redirect?.account) client.setActiveAccount(redirect.account);
      return client;
    })();
  }
  return clientPromise;
}

export async function initializeAuthentication() {
  const config = await loadConfiguration();
  if (config.enabled) {
    const client = await getClient(config);
    if (!client.getActiveAccount() && !client.getAllAccounts().length) {
      await client.loginRedirect({ scopes: [config.apiScope] });
    }
  }
  return config;
}

export async function getAccessToken() {
  const config = await initializeAuthentication();
  if (!config.enabled) return null;
  const client = await getClient(config);
  const account = client.getActiveAccount() || client.getAllAccounts()[0];
  if (!account) {
    await client.loginRedirect({ scopes: [config.apiScope] });
    return null;
  }
  client.setActiveAccount(account);
  try {
    const result = await client.acquireTokenSilent({ account, scopes: [config.apiScope] });
    return result.accessToken;
  } catch (error) {
    if (error instanceof window.msal.InteractionRequiredAuthError) {
      await client.acquireTokenRedirect({ account, scopes: [config.apiScope] });
      return null;
    }
    throw error;
  }
}
