'use strict';
// Usage: node scripts/gen-vapid.js
// Prints .env lines for Web Push (iPhone PWA notifications).
// Keep VAPID_PRIVATE_KEY secret, never commit .env. Rotating keys
// invalidates existing push subscriptions (users re-enable notifications).
const { generateVapidKeys } = require('../push');
const { publicKey, privateKey } = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('VAPID_SUBJECT=mailto:rajpragur@gmail.com');
