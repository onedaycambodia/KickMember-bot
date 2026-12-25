// Run ONCE on your computer:  node gen_session.js
// It logs in with your phone number and prints TG_SESSION. Put that string in Railway variables. Keep it SECRET (it is a full login of the account).
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise(r => rl.question(q, r));
(async () => {
    const apiId = Number(process.env.TG_API_ID || await ask('API ID: '));
    const apiHash = process.env.TG_API_HASH || await ask('API HASH: ');
    const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
    await client.start({
        phoneNumber: () => ask('Phone (+855...): '),
        password: () => ask('2FA password (if any): '),
        phoneCode: () => ask('Code from Telegram: '),
        onError: (e) => console.error(e.message)
    });
    console.log('\nTG_SESSION=' + client.session.save());
    await client.disconnect(); rl.close(); process.exit(0);
})();
