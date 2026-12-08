import dotenv from 'dotenv';
import { createGateway } from './gateway.js';
import { createStarClubBot } from './bot.js';
dotenv.config();
const role = process.argv[2];
const app = createGateway({role, workerUrl:process.env.CORE_API_URL, adminUrl:process.env.ADMIN_INTERNAL_URL});
let stopping = false;
let currentBot = null;
let botRetry = null;
let delay = 2000;
// The bot has no database imports; it only supplies existing Web App links.
// The API worker retains BOT_TOKEN independently to verify Telegram initData.
function startBot() {
  if (stopping) return;
  let bot;
  try { bot = createStarClubBot(); }
  catch (err) { console.error('Telegram bot configuration error:', err.message); return; }
  currentBot = bot;
  // launch() resolves only when polling ends; use callback for the initial handshake.
  bot.launch({}, () => { console.log('StarClub Telegram identity confirmed; starting polling'); })
    .then(() => { if (!stopping) console.warn('Telegram polling ended; restarting'); })
    .catch(err => { if (!stopping) console.error('Telegram polling failed:', err?.code || err?.response?.error_code || err?.name || 'ERROR'); })
    .finally(() => {
      if (currentBot === bot) currentBot = null;
      if (!stopping) { botRetry = setTimeout(startBot, delay); delay = Math.min(delay * 2, 60000); }
    });
}
const server = app.listen(Number(process.env.PORT || 8080), '::', () => {
  console.log(`StarClub ${role} gateway listening on ${process.env.PORT || 8080}`);
  if (role === 'miniapp' && String(process.env.RUN_BOT || 'true') !== 'false') startBot();
});
// Allow large uploads and slow legacy SQLite->PG snapshots, without premature proxy retries.
server.requestTimeout = 600000;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  clearTimeout(botRetry);
  try { currentBot?.stop(signal); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 15000).unref();
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
