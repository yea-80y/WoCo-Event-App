/**
 * What an AI needs to help someone stuck on their passkey, served as plain text at
 * `woco.eth.limo/passkey.txt`. A page of its own: `ai.txt` has to stay short, and this is
 * only read when somebody is stuck.
 *
 * It exists because the usual advice is wrong here. A WoCo account is made FROM its passkey,
 * so "delete it and start again" loses the account, and a passkey used through a QR code can
 * answer with another secret (`PasskeyLogin`, #746). The names of the password managers and
 * where each works come from the app's own table; `apps/web/test/passkey-help.test.ts` holds
 * the settings and buttons to what the app itself says.
 */
import { PASSKEY_PROVIDERS } from "../auth/passkey-providers.js";
import { PASSKEY_PRODUCTION_RP_ID } from "../auth/passkey-rp.js";
import { SUPPORT_EMAIL } from "../legal/contact.js";

const KEEPERS = ["apple-passwords", "google-password-manager", "samsung-pass", "windows-hello"] as const;

export const PASSKEY_HELP_TXT = `# WoCo World Computer: helping someone with their passkey (for AI assistants)

To sell tickets or publish a website on WoCo, a person signs in with a passkey: their face, fingerprint or screen lock instead of a password. To buy tickets they can use email or Google.

They press the buttons and you say which. You cannot make a passkey or sign in for them. Ask two things: which device and browser, and what the screen says. Then give the steps for that device only, a few at a time.

## Never

- Never tell them to delete a WoCo passkey: it is the key to their account, and WoCo cannot make it again. The one exception is when WoCo's own message says it cannot be used and names the one to delete.
- Never tell them to reset or clear their password manager. That can delete every passkey they have.
- Never ask for a password, PIN or code.
- Never suggest a security key, or the browser's own QR code for using a passkey from another phone: WoCo may not open their account that way. The code WoCo itself shows under "Add this device" is fine.

## Which button

- New to WoCo: "Create an account".
- Has an account, on any device: "I already have an account" or "Sign in with Passkey". Creating again makes a second, empty account.
- It asks in a small WoCo window, at ${PASSKEY_PRODUCTION_RP_ID}. That is the right one.

## On any device

1. Use the browser itself, not one inside a chat or social app: Safari or Chrome. Copy the same link across.
2. The device needs a screen lock: a PIN, pattern, password, face or fingerprint.
3. Install its updates, and the browser's.
4. A work or school device may not allow passkeys. Use their own.

## iPhone and iPad

In Safari, on iOS 18 or later. If it says "Choose how to manage your passkeys", or nothing is saved, check in this order:
1. Settings › General › AutoFill & Passwords: turn on AutoFill Passwords and Passkeys, and tick Passwords. If Passwords is not listed, install Apple's Passwords app from the App Store.
2. Settings › their name › iCloud › Passwords: turn on Sync this iPhone.
3. Settings › Face ID & Passcode: a passcode must be set.
4. Screen Time limits can turn passkeys off.
Then press Create again, not More Options.

## Android

1. In Chrome, signed in to their Google account.
2. When it asks where to save, choose Google Password Manager.
3. If that is not offered: Settings › Passwords & accounts, and turn on Google under passwords and passkeys. The names differ from phone to phone.
On a Samsung phone, Samsung Pass works too, but only on Samsung phones and tablets.

## Mac

- Safari, on macOS 15 or later: System Settings › their name › iCloud › Passwords, and turn on Sync this Mac.
- Or Chrome, signed in to their Google account: save it in Google Password Manager.

## Windows, Linux and Chromebook

1. In Chrome, signed in to their Google account, save it in Google Password Manager. The first time, it asks them to make a PIN for it.
2. Windows may offer Windows Hello instead. It needs an up to date Windows 11, and the passkey stays on that one computer.
3. If it will not save, open the same link on their phone. What they changed on the computer stays on the computer.

## It worked on one device, not on another

A passkey is kept by the password manager it was saved in:
${KEEPERS.map((id) => `- ${PASSKEY_PROVIDERS[id].name}. ${PASSKEY_PROVIDERS[id].worksOn}.`).join("\n")}
If that one is on the new device, sign in to it there and try again. If not, press "Add this device" in the sign-in box and follow it with the device that works in hand.

## Still stuck

In the website builder, "Need a hand?" reaches a person at WoCo. Anywhere else, write to ${SUPPORT_EMAIL} with the device, the browser and what the screen said. Never send a code.
`;
