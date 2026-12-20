'use strict';
// Validate before placing a credential in an HTTP header. Never return the
// invalid input in an error, including a decryption result from another app.
function validGeminiKey(value) {
  return typeof value === 'string' && /^AIza[A-Za-z0-9_-]{30,100}$/.test(value.trim());
}
module.exports = { validGeminiKey };
