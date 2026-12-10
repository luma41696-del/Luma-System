/**
 * Firebase Cloud Messaging service worker.
 * Handles push notifications while no Luma tab is focused.
 *
 * Registered from the settings screen with an explicit scope (see settings.js),
 * so it works under /system/ as well as at a server root. Every address here is
 * relative to this file for the same reason.
 */

importScripts('https://www.gstatic.com/firebasejs/12.17.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.17.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyCkSJwy2lBbgQJD9W6mdDPuV15nttJhIwk',
  authDomain: 'luma-web-d3550.firebaseapp.com',
  databaseURL: 'https://luma-web-d3550-default-rtdb.firebaseio.com',
  projectId: 'luma-web-d3550',
  storageBucket: 'luma-web-d3550.firebasestorage.app',
  messagingSenderId: '1005101836242',
  appId: '1:1005101836242:web:42f3e19d5b4534a2c1ca0b'
});

const messaging = firebase.messaging();

const at = (file) => new URL(file, self.location).href;
const DASHBOARD = at('dashboard.html');

messaging.onBackgroundMessage((payload) => {
  const { title, body } = payload.notification || {};
  self.registration.showNotification(title || 'إشعار جديد', {
    body: body || '',
    icon: at('assets/logo/luma-mark-yellow.png'),
    badge: at('assets/logo/favicon.png'),
    dir: 'rtl',
    lang: 'ar',
    data: { link: payload.fcmOptions?.link || DASHBOARD }
  });
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.link || DASHBOARD, self.location).href;
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.startsWith(DASHBOARD) && 'focus' in client) {
          client.navigate(target);
          return client.focus();
        }
      }
      return clients.openWindow(target);
    })
  );
});
