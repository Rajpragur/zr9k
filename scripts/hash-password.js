'use strict';
// Usage: node scripts/hash-password.js raj 'the-password-raj-chooses'
// Prints the .env line. Never commit the real .env.
const crypto = require('crypto');
const [user, password] = process.argv.slice(2);
if (!['raj', 'prakhar', 'manya'].includes(user) || !password) {
  console.error("Usage: node scripts/hash-password.js <raj|prakhar|manya> '<password>'");
  process.exit(1);
}
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 32);
console.log(`${user.toUpperCase()}_PASSWORD_HASH=scrypt:${salt.toString('hex')}:${hash.toString('hex')}`);
