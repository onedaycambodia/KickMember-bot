// Standalone kick service (it uses a normal Telegram USER account via MTProto).
// Rule: anyone who is a member of CHANNEL 2 (old or new) is removed from CHANNEL 1.
//
// Railway variables:
//   TG_API_ID, TG_API_HASH, TG_SESSION
//   KICK_FROM_1   channel 1: people are KICKED from here
//   IF_IN_1       ... if they are a member of this channel
//   KICK_FROM_2   second pair (optional): people are KICKED from here
//   IF_IN_2       ... if they are a member of this channel
//   KICK_INTERVAL_MIN        optional, full re-scan every N minutes (default 30; 0 = scan only once at startup)
//   KICK_DRY_RUN             optional, "1" = only log who would be kicked, kick nobody (use this first!)
//   KICK_BAN                 default: permanent ban. "0" = only kick (user can re-join)
//   KICK_FAST_SEC            optional, check the newest members every N seconds (default 5; 0 = off)
//   KICK_NOTIFY              optional, a Telegram user id; gets a message from the account for each kick (e.g. your own id)
//
// The account must be admin in all channels, with the "Ban users" right in the KICK_FROM channels.
// The account's own id, creators, admins, bots and ADMIN_IDS are never kicked.

const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Raw } = require('telegram/events');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('[sessionkick]', ...a);


// A Pyrogram session string (urlsafe base64, 351-362 chars, usually starts with "AQ"/"BQ") is converted to the gramjs format.
const DC_IP = { 1: '149.154.175.53', 2: '149.154.167.51', 3: '149.154.175.100', 4: '149.154.167.91', 5: '91.108.56.130' };
function fromPyrogram(str) {
    const b = Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    let dc, key;
    if (b.length === 271) { dc = b[0]; key = b.subarray(6, 262); }       // Pyrogram v2: dc(1) api_id(4) test(1) key(256) uid(8) bot(1)
    else if (b.length === 267) { dc = b[0]; key = b.subarray(2, 258); }  // Pyrogram v1: dc(1) test(1) key(256) uid(8) bot(1)
    else throw new Error('unknown session format (decoded ' + b.length + ' bytes)');
    if (!DC_IP[dc]) throw new Error('unknown dc ' + dc);
    const out = Buffer.alloc(263);
    out[0] = dc; Buffer.from(DC_IP[dc].split('.').map(Number)).copy(out, 1); out.writeUInt16BE(443, 5); key.copy(out, 7);
    return '1' + out.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

async function flood(fn) { // retry once-per-flood-wait, so a rate limit never kills the scan
    for (let i = 0; i < 5; i++) {
        try { return await fn(); }
        catch (e) {
            const secs = e.seconds || (/FLOOD_WAIT_(\d+)/.exec(e.errorMessage || e.message || '') || [])[1];
            if (!secs) throw e;
            log(`flood wait ${secs}s`);
            await sleep((Number(secs) + 1) * 1000);
        }
    }
    throw new Error('too many flood waits');
}

async function start() {
    const clean = (v) => String(v || '').trim().replace(/^['"]|['"]$/g, '');
    const TG_API_ID = clean(process.env.TG_API_ID), TG_API_HASH = clean(process.env.TG_API_HASH), CH2_ID = clean(process.env.IF_IN_1);
    const CH3_ID = clean(process.env.KICK_FROM_2), CH4_ID = clean(process.env.IF_IN_2);
    const TG_SESSION = clean(process.env.TG_SESSION).replace(/^TG_SESSION\s*=\s*/, '').replace(/\s+/g, ''); // tolerate a pasted "TG_SESSION=" prefix, quotes, spaces, line breaks
    const CH1_ID = clean(process.env.KICK_FROM_1);
    const RULE_A = !!(CH1_ID && CH2_ID), RULE_B = !!(CH3_ID && CH4_ID);
    if (!TG_API_ID || !TG_API_HASH || !TG_SESSION || (!RULE_A && !RULE_B)) {
        log('disabled (set TG_API_ID, TG_API_HASH, TG_SESSION and KICK_FROM_1 + IF_IN_1 and/or KICK_FROM_2 + IF_IN_2)');
        return;
    }
    const DRY = process.env.KICK_DRY_RUN === '1';
    const BAN = process.env.KICK_BAN !== '0'; // permanent ban by default
    const INTERVAL = process.env.KICK_INTERVAL_MIN !== undefined ? Number(process.env.KICK_INTERVAL_MIN) : 30;
    const NOTIFY = process.env.KICK_NOTIFY ? Number(process.env.KICK_NOTIFY) : null;
    const PROTECTED = new Set((process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean));

    let sessStr = TG_SESSION;
    if (sessStr[0] !== '1') { try { sessStr = fromPyrogram(sessStr); log('TG_SESSION looks like a Pyrogram session, converted automatically'); } catch (e) { log('TG_SESSION conversion failed:', e.message); } }
    let sess;
    try { sess = new StringSession(sessStr); } catch (e) { log(`TG_SESSION is not a valid session string (length ${TG_SESSION.length}, starts with "${TG_SESSION.slice(0, 3)}"). Make a new one with: npm run session`); return; }
    const client = new TelegramClient(sess, Number(TG_API_ID), TG_API_HASH, { connectionRetries: 10, autoReconnect: true });
    await client.connect();
    if (!(await client.checkAuthorization())) { log('session is not valid anymore, make a new one with: node gen_session.js'); return; }
    const me = await client.getMe();
    PROTECTED.add(String(me.id));
    // A string session starts with an empty entity cache: load the chat list so channel ids can be resolved.
    try { await flood(() => client.getDialogs({})); } catch (e) { log('getDialogs failed:', e.errorMessage || e.message); }


    // One rule = "anyone who is a member of CH2 is removed from CH1". Runs once per pair of channels.
    async function runRule(CH1_ID, CH2_ID, label) {
        const ch1 = await client.getInputEntity(Number(CH1_ID));
        const ch2 = await client.getInputEntity(Number(CH2_ID));
        const ch1Id = String(CH1_ID).replace(/^-100/, ''), ch2Id = String(CH2_ID).replace(/^-100/, '');
        log(`[${label}] started as ${me.username || me.id} | kick from=${CH1_ID} if in=${CH2_ID} | dry-run=${DRY} ban=${BAN}`);

        // ids of admins/creator of channel 1 (never kicked)
        async function adminIds(channel) {
            const s = new Set();
            for await (const u of client.iterParticipants(channel, { filter: new Api.ChannelParticipantsAdmins() })) s.add(String(u.id));
            return s;
        }

        async function kick(userId, why, inputUser) {
            const tag = `${userId} (${why})`;
            if (DRY) { log('DRY-RUN would kick', tag); return; }
            const user = inputUser || await client.getInputEntity(userId);
            await flood(() => client.invoke(new Api.channels.EditBanned({
                channel: ch1, participant: user,
                bannedRights: new Api.ChatBannedRights({ untilDate: 0, viewMessages: true })
            })));
            if (!BAN) { // "kick" = ban then unban, so the user is out but not blacklisted
                await flood(() => client.invoke(new Api.channels.EditBanned({
                    channel: ch1, participant: user,
                    bannedRights: new Api.ChatBannedRights({ untilDate: 0 })
                })));
            }
            log('kicked', tag);
            if (NOTIFY) client.sendMessage(NOTIFY, { message: `🚫 Kicked ${userId} from ${CH1_ID} (also in ${CH2_ID})` }).catch(() => {});
        }

        async function isMember(channel, user) {
            try {
                const res = await flood(() => client.invoke(new Api.channels.GetParticipant({ channel, participant: user })));
                const p = (res && res.participant) || {};
                // Telegram can answer with a "left" or "banned and gone" record instead of an error
                return !(p.className === 'ChannelParticipantLeft' || (p.className === 'ChannelParticipantBanned' && p.left));
            } catch (e) {
                if (/USER_NOT_PARTICIPANT/.test(e.errorMessage || e.message)) return false;
                throw e;
            }
        }

        // ---------- 1) full scan: every current member of channel 2 (old + new) ----------
        // Telegram shows only about 200 members per query in a broadcast channel,
        // so after the "recent" list we also search by first letters/digits and merge the results.
        const LETTERS = [...'abcdefghijklmnopqrstuvwxyz0123456789'];
        const KHMER = [...'កខគឃងចឆជឈញដឋឌឍណតថទធនបផពភមយរលវសហឡអ'];
        async function listAll(channel, total, recentOnly) {
            const map = new Map();
            async function query(filter) { // returns how many members this query gave
                let offset = 0;
                for (;;) {
                    const res = await flood(() => client.invoke(new Api.channels.GetParticipants({ channel, filter, offset, limit: 200, hash: 0 })));
                    const parts = res.participants || [];
                    if (!parts.length) return offset;
                    const members = new Set(parts.map(p => String(p.userId)));
                    for (const u of (res.users || [])) if (members.has(String(u.id))) map.set(String(u.id), u);
                    offset += parts.length;
                    await sleep(300);
                }
            }
            await query(new Api.ChannelParticipantsRecent());
            const queue = recentOnly ? [] : [...LETTERS, ...KHMER];
            while (queue.length && !(total && map.size >= total)) {
                const q = queue.shift();
                const n = await query(new Api.ChannelParticipantsSearch({ q }));
                if (n >= 200 && q.length < 2) queue.push(...LETTERS.map(c => q + c)); // result was cut off: search deeper
                await sleep(300);
            }
            return map;
        }
        async function totalOf(channel) {
            try { const f = await flood(() => client.invoke(new Api.channels.GetFullChannel({ channel }))); return Number(f.fullChat.participantsCount) || 0; }
            catch (e) { return 0; }
        }
        const inputUserOf = (u) => (u && u.accessHash !== undefined) ? new Api.InputUser({ userId: u.id, accessHash: u.accessHash }) : undefined;

        let scanning = false;
        async function scan() {
            if (scanning) return;
            scanning = true;
            try {
                const keep = new Set([...PROTECTED, ...(await adminIds(ch1))]);
                const [t1, t2] = [await totalOf(ch1), await totalOf(ch2)];
                // if the IF_IN list is complete, each of them is checked directly: no need to search the big channel
                const m2 = await listAll(ch2, t2);
                const m1 = await listAll(ch1, t1, t2 > 0 && m2.size >= t2);
                log(`listed channel1=${m1.size}/${t1 || '?'} channel2=${m2.size}/${t2 || '?'}`);
                const complete1 = t1 > 0 && m1.size >= t1, complete2 = t2 > 0 && m2.size >= t2;
                // check everybody found in EITHER channel against the other one
                const everyone = new Map([...m1, ...m2]);
                let kicked = 0, checkedOne = 0;
                for (const [id, u] of everyone) {
                    if (u.bot || u.deleted || keep.has(id)) continue;
                    let in1 = m1.has(id), in2 = m2.has(id);
                    try {
                        if (!in1 && !complete1) { checkedOne++; in1 = await isMember(ch1, inputUserOf(u)); await sleep(250); }
                        if (in1 && !in2 && !complete2) { checkedOne++; in2 = await isMember(ch2, inputUserOf(u)); await sleep(250); }
                    } catch (e) { log('check failed', id, e.errorMessage || e.message); continue; }
                    if (!in1 || !in2) continue;
                    try { await kick(id, 'in both channels', inputUserOf(u)); kicked++; }
                    catch (e) { log('kick failed', id, e.errorMessage || e.message); }
                    await sleep(1500); // be gentle with Telegram
                }
                log(`scan done: ${DRY ? 'would kick' : 'kicked'} ${kicked} (checked one by one: ${checkedOne})`);
            } catch (e) { log('scan error:', e.errorMessage || e.message); }
            finally { scanning = false; }
        }

        // kick one user from channel 1 if he is in BOTH channels (never admins / protected)
        async function checkAndKick(uid, why, inputUser) {
            if (PROTECTED.has(uid)) return;
            // a numeric id is looked up in the cache; a string would be treated as a phone number
            const user = inputUser || await client.getInputEntity(Number(uid));
            if (!(await isMember(ch1, user)) || !(await isMember(ch2, user))) return;
            if ((await adminIds(ch1)).has(uid)) return;
            await kick(uid, why, user);
        }

        // ---------- 2) fast poll: newest joiners of BOTH channels every few seconds ----------
        const FAST = process.env.KICK_FAST_SEC !== undefined ? Number(process.env.KICK_FAST_SEC) : 5;
        const seen = new Set(); // channel:user:joinDate, so somebody who joins again is checked again
        let fastBusy = false;
        async function fastPoll() {
            if (fastBusy) return; // keeps running during a long full scan
            fastBusy = true;
            try {
                for (const [channel, name] of [[ch1, 'channel 1'], [ch2, 'channel 2']]) {
                    const res = await flood(() => client.invoke(new Api.channels.GetParticipants({
                        channel, filter: new Api.ChannelParticipantsRecent(), offset: 0, limit: 50, hash: 0
                    })));
                    const users = new Map((res.users || []).map(u => [String(u.id), u]));
                    for (const p of (res.participants || [])) {
                        const id = String(p.userId), u = users.get(id), key = `${name}:${id}:${p.date || 0}`;
                        if (!u || u.bot || u.deleted || seen.has(key)) continue;
                        try { await checkAndKick(id, `new member of ${name}`, inputUserOf(u)); seen.add(key); }
                        catch (e) { log('fast kick failed', id, e.errorMessage || e.message); }
                        await sleep(200);
                    }
                }
                if (seen.size > 40000) seen.clear();
            } catch (e) { log('fast poll error:', e.errorMessage || e.message); }
            finally { fastBusy = false; }
        }

        // ---------- 3) live join updates, when Telegram sends them ----------
        client.addEventHandler(async (upd) => {
            try {
                const cid = String(upd.channelId);
                if ((cid !== ch1Id && cid !== ch2Id) || !upd.newParticipant) return;
                const np = upd.newParticipant;
                if (np.className === 'ChannelParticipantBanned' || np.className === 'ChannelParticipantLeft') return; // left / banned, not a join
                const uid = String(upd.userId);
                await checkAndKick(uid, 'just joined', inputUserOf(upd._entities && upd._entities.get(uid)));
            } catch (e) { log('live handler:', e.errorMessage || e.message); }
        }, new Raw({ types: [Api.UpdateChannelParticipant] }));

        await scan();
        if (FAST > 0) setInterval(fastPoll, FAST * 1000);
        if (INTERVAL > 0) setInterval(scan, INTERVAL * 60 * 1000);
    }

    const fail = (label) => (e) => log(`[${label}] failed:`, e.errorMessage || e.message);
    if (RULE_A) await runRule(CH1_ID, CH2_ID, 'rule 1').catch(fail('rule 1'));
    if (RULE_B) await runRule(CH3_ID, CH4_ID, 'rule 2').catch(fail('rule 2'));
}

start().catch(e => { console.error('[sessionkick] fatal:', e.errorMessage || e.message); process.exit(1); });
