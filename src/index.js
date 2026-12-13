import 'dotenv/config';
import fs from 'node:fs/promises';
import { Client, GatewayIntentBits, Partials } from 'discord.js';
import schedule from 'node-schedule';
import { parseTime, formatTime } from './utils/parseTime.js';
import {
  EASTERN_TZ,
  nextEasternWallTime,
  startOfEasternDay,
} from './utils/easternTime.js';
import { BOOKING_DAY, BOOKING_URL } from '../scripts/booking-flow.mjs';

const REACTION_EMOJI = '✋';
const POLL_TEXT = "Who's in for squash this week? React below 👇";

/** Default time to post the weekly poll on Sundays (e.g. "12:35pm"). Eastern Time; override with POLL_TIME env. */
const DEFAULT_POLL_TIME = '9:00am';
/** Default time to run the booking script the same day (e.g. "12:45pm"). Eastern Time; override with BOOKING_TIME env. */
const DEFAULT_BOOKING_TIME = '6:00pm';

/** When true, speed up timings for local testing (poll 1 min from start, booking 2 min from start). */
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';
/** @type {{ messageId: string, channelId: string } | null} */
let scheduledPoll = null;

/** @type {schedule.Job | null} */
let bookingJob = null;

/** Poll message IDs a booking has already run for, so two jobs never book the same poll twice. */
const bookedPollIds = new Set();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction],
});

function getCommandPrefix() {
  return (process.env.COMMAND_PREFIX || '!').trim();
}

/** Booking time from env. Uses DEFAULT_BOOKING_TIME if unset. */
function getBookingTime() {
  const raw = (process.env.BOOKING_TIME || DEFAULT_BOOKING_TIME).trim();
  try {
    return parseTime(raw);
  } catch (e) {
    console.warn(
      `Invalid BOOKING_TIME "${raw}", using ${DEFAULT_BOOKING_TIME}. ${e.message}`,
    );
    return parseTime(DEFAULT_BOOKING_TIME);
  }
}

/** Channel ID where the weekly poll is posted (required for Sunday auto-post). */
function getPollChannelId() {
  return (process.env.DISCORD_POLL_CHANNEL_ID || '').trim();
}

/** When set, Playwright records runs; on booking failure the bot may post the video here. Unset = no recording. */
function getVideoChannelId() {
  return (process.env.DISCORD_VIDEO_CHANNEL_ID || '').trim();
}

/** Poll time from env. Uses DEFAULT_POLL_TIME if unset. */
function getPollTime() {
  const raw = (process.env.POLL_TIME || DEFAULT_POLL_TIME).trim();
  try {
    return parseTime(raw);
  } catch (e) {
    console.warn(
      `Invalid POLL_TIME "${raw}", using ${DEFAULT_POLL_TIME}. ${e.message}`,
    );
    return parseTime(DEFAULT_POLL_TIME);
  }
}

/** Unicode poll reaction only (not custom emoji). */
function matchesPollEmoji(reaction) {
  const e = reaction.emoji;
  if (e.id) return false;
  return e.name === REACTION_EMOJI;
}

function isPollMessage(message) {
  return message.content === POLL_TEXT;
}

async function countReactions(message) {
  try {
    const reaction = message.reactions.cache.find((r) => matchesPollEmoji(r));
    if (!reaction) return 0;
    await reaction.users.fetch();
    const users = reaction.users.cache.filter((u) => !u.bot);

    return users.size;
  } catch (e) {
    console.error('Failed to count reactions:', e);
    return 0;
  }
}

/** Channel for bot diagnostics (e.g. preflight failures). Falls back to DISCORD_VIDEO_CHANNEL_ID. */
function getTestChannelId() {
  return (process.env.DISCORD_TEST_CHANNEL_ID || '').trim() || getVideoChannelId();
}

const WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
];

/** Weekday before BOOKING_DAY (e.g. "Tuesday" -> "Monday"), or null if BOOKING_DAY isn't a weekday name. */
function getPreflightDay() {
  const i = WEEKDAYS.findIndex(
    (d) => d.toLowerCase() === BOOKING_DAY.toLowerCase(),
  );
  if (i === -1) return null;
  return WEEKDAYS[(i + WEEKDAYS.length - 1) % WEEKDAYS.length];
}

/**
 * Runs the booking script.
 * Returns an object { ok: boolean, videoPath: string | null } when DISCORD_VIDEO_CHANNEL_ID is set (recording).
 * @param {number} count
 * @param {Record<string, string>} [envOverrides] - extra env for the script (e.g. for the preflight dry run)
 */
async function runBooking(count, envOverrides = {}) {
  const { spawn } = await import('child_process');
  return new Promise((resolve) => {
    console.log(`Running booking for ${count} court(s)...`);
    const env = {
      ...process.env,
      COURT_COUNT: String(count),
      ...envOverrides,
    };
    const child = spawn('node', ['src/run-booking.js'], {
      env,
      cwd: process.cwd(),
      stdio: ['inherit', 'pipe', 'pipe'],
    });

    let videoPath = null;
    /** @type {number[] | null} */
    let courtsBooked = null;
    /** @type {number[]} */
    let slotTakenCourts = [];
    let dayUnavailable = false;

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      process.stdout.write(chunk);
      const videoMatch = text.match(/VIDEO_PATH=(.+)\s*$/m);
      if (videoMatch) {
        videoPath = videoMatch[1].trim();
      }
      if (/DAY_UNAVAILABLE=1/.test(text)) {
        dayUnavailable = true;
      }
      const courtsMatch = text.match(/COURTS_BOOKED=([0-9,\s]+)/m);
      if (courtsMatch) {
        const raw = courtsMatch[1].trim();
        courtsBooked = raw
          .split(',')
          .map((s) => parseInt(s.trim(), 10))
          .filter((n) => !Number.isNaN(n));
      }
      const takenMatch = text.match(/SLOT_TAKEN_COURTS=([0-9,]+)/m);
      if (takenMatch) {
        slotTakenCourts = takenMatch[1]
          .split(',')
          .map((s) => parseInt(s, 10))
          .filter((n) => !Number.isNaN(n));
      }
    });

    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
    });

    child.on('close', (code) => {
      if (code !== 0) console.error(`Booking script exited with code ${code}`);
      resolve({
        ok: code === 0,
        videoPath,
        courtsBooked: courtsBooked || [],
        slotTakenCourts,
        dayUnavailable,
      });
    });
  });
}

/**
 * Silently dry-runs the booking flow for the day before BOOKING_DAY (already listed on the site when
 * the poll goes out) to catch site/HTML changes before the real booking. Logs the result; posts to the
 * test channel only on failure.
 */
async function runPreflightCheck() {
  const day = getPreflightDay();
  if (!day) {
    console.warn(
      `[preflight] BOOKING_DAY "${BOOKING_DAY}" is not a weekday name; skipping preflight check.`,
    );
    return;
  }

  console.log(`[preflight] Dry-running booking flow for ${day}...`);
  let error = null;
  try {
    const { ok, courtsBooked, slotTakenCourts, dayUnavailable } =
      await runBooking(1, {
        DRY_RUN: 'true',
        DRY_RUN_CLICK_DELAY: '0',
        BOOKING_DAY: day,
        DAY_RETRY_MINUTES: '0',
        // No recording for the preflight run.
        DISCORD_VIDEO_CHANNEL_ID: '',
      });
    if (!ok) {
      error = `the booking script crashed while dry-running ${day} (the site's HTML may have changed). Check the server logs.`;
    } else if (dayUnavailable) {
      error = `${day} was not listed on any court. The site may have changed, or ${BOOKING_DAY} may not show up tonight.`;
    } else if (courtsBooked.length) {
      console.log(
        `[preflight] PASS: reached the contact form for ${day} on court ${courtsBooked[0]}.`,
      );
    } else if (slotTakenCourts.length) {
      console.log(
        `[preflight] PASS (partial): ${day} is listed, but the slot was taken on court(s) ${slotTakenCourts.join(', ')}, so the contact form wasn't checked.`,
      );
    } else {
      error = `${day} was listed, but no matching time slot was found on any court (the site's HTML may have changed).`;
    }
  } catch (e) {
    error = `the preflight check threw: ${e.message}`;
  }

  if (!error) return;
  console.error(`[preflight] FAIL: ${error}`);

  const testChannelId = getTestChannelId();
  if (!testChannelId) {
    console.warn(
      '[preflight] No DISCORD_TEST_CHANNEL_ID or DISCORD_VIDEO_CHANNEL_ID set; not posting the failure.',
    );
    return;
  }
  try {
    const channel = await client.channels.fetch(testChannelId);
    await channel.send(
      `⚠️ Booking preflight check failed: ${error} The upcoming ${BOOKING_DAY} booking may not work: ${BOOKING_URL}`,
    );
  } catch (e) {
    console.error('[preflight] Failed to post to test channel:', e);
  }
}

/**
 * Finds the poll the bot posted today (Eastern Time) in the given channel: the newest message
 * from this bot whose text is exactly POLL_TEXT. Reads the channel history rather than memory,
 * so it still works after the bot restarts between the poll and the booking.
 * @param {import('discord.js').TextBasedChannel} channel
 * @returns {Promise<import('discord.js').Message | null>}
 */
async function findTodaysPollMessage(channel) {
  const dayStart = startOfEasternDay().getTime();
  let before;
  // Up to 1,000 messages back; stop once we pass the start of today.
  for (let page = 0; page < 10; page++) {
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (batch.size === 0) return null;
    // Collections from fetch are newest-first.
    for (const message of batch.values()) {
      if (message.createdTimestamp < dayStart) return null;
      if (message.author.id === client.user.id && isPollMessage(message)) {
        return message;
      }
    }
    before = batch.last().id;
  }
  return null;
}

/** Posts a diagnostic message to the test channel, if one is configured. */
async function postToTestChannel(text) {
  const testChannelId = getTestChannelId();
  if (!testChannelId) return;
  try {
    const channel = await client.channels.fetch(testChannelId);
    await channel.send(text);
  } catch (e) {
    console.error('Failed to post to test channel:', e);
  }
}

/**
 * The weekly booking job: finds today's poll in the poll channel and books for its reactions.
 * @param {string} pollChannelId
 */
async function runWeeklyBooking(pollChannelId) {
  try {
    const channel = await client.channels.fetch(pollChannelId);
    const poll = await findTodaysPollMessage(channel);
    if (!poll) {
      const msg = `⚠️ Booking time, but I couldn't find today's poll in <#${pollChannelId}>, so I didn't book anything. Book manually: ${BOOKING_URL}`;
      console.error(`[booking] ${msg}`);
      await postToTestChannel(msg);
      return;
    }
    console.log(
      `[booking] Found today's poll ${poll.id} (posted ${poll.createdAt.toISOString()}).`,
    );
    await runScheduledBooking(channel.id, poll.id);
  } catch (e) {
    console.error('Weekly booking job failed:', e);
  }
}

async function deleteBookingVideoFile(videoPath) {
  if (!videoPath) return;
  try {
    await fs.unlink(videoPath);
  } catch (e) {
    console.warn(`Could not delete booking video ${videoPath}:`, e.message);
  }
}

function scheduleBookingForToday(channelId, messageId) {
  let runAt;
  if (DRY_RUN) {
    // In DRY_RUN, always book 5 seconds from poll being sent
    runAt = new Date(Date.now() + 5 * 1000);
  } else {
    const { hour, minute } = getBookingTime();
    runAt = nextEasternWallTime(hour, minute);
  }

  if (bookingJob) bookingJob.cancel();
  scheduledPoll = { channelId, messageId };

  bookingJob = schedule.scheduleJob(runAt, async () => {
    try {
      await runScheduledBooking(channelId, messageId);
    } finally {
      scheduledPoll = null;
      bookingJob = null;
    }
  });
}

/**
 * Counts reactions on the poll message and runs the booking, posting the result to the poll's channel.
 * Runs at most once per poll message.
 * @param {string} channelId
 * @param {string} messageId
 */
async function runScheduledBooking(channelId, messageId) {
  if (bookedPollIds.has(messageId)) {
    console.log(`Booking already ran for poll ${messageId}; skipping.`);
    return;
  }
  bookedPollIds.add(messageId);
  console.log(
    `Booking job running at ${new Date().toISOString()} for poll ${messageId}`,
  );
  try {
    const channel = await client.channels.fetch(channelId);
    const message = await channel.messages.fetch(messageId);
    const attendees = await countReactions(message); // excludes bot
    // Pairs per court: floor(attendees/2), min 1 court (e.g. 5 → 2, 4 → 2, 6 → 3)
    const baseCourts = Math.floor(attendees / 2);
    const courts = DRY_RUN ? attendees * 2 + 1 : baseCourts;

    if (courts < 1) {
      await channel.send('Not enough attendees to book courts');
      return;
    }

    const { ok, videoPath, courtsBooked, dayUnavailable } =
      await runBooking(courts);
    try {
      if (ok) {
        let bookedMsg;
        if (dayUnavailable) {
          bookedMsg = `${BOOKING_DAY} never showed up on the booking site after an hour of checking. You needed ${courts} court${courts > 1 ? 's' : ''}. Keep an eye on the booking site: ${BOOKING_URL}`;
        } else if (courtsBooked && courtsBooked.length) {
          const list = courtsBooked.join(', ');
          if (courtsBooked.length === courts) {
            bookedMsg = `Booked court${courtsBooked.length > 1 ? 's' : ''}: ${list}! Enjoy your nachos!`;
          } else {
            bookedMsg = `I could only get court${courtsBooked.length > 1 ? 's' : ''}: ${list}. You needed ${courts} court${courts > 1 ? 's' : ''}. Keep an eye on the booking site to see if any courts become available: ${BOOKING_URL}`;
          }
        } else {
          bookedMsg = `I could not get any courts. You needed ${courts} court${courts > 1 ? 's' : ''}. Keep an eye on the booking site to see if any courts become available: ${BOOKING_URL}`;
        }
        await channel.send(bookedMsg);
      } else {
        await channel.send(
          `⚠️ The booking script failed for **${courts}** court(s). Check the server logs and try booking manually.`,
        );
      }

      const shouldSendVideo =
        !ok || dayUnavailable || courtsBooked.length < courts;
      if (shouldSendVideo && !videoPath) {
        console.warn(
          'Booking did not fully succeed but there is no recording to post (is DISCORD_VIDEO_CHANNEL_ID set?).',
        );
      }
      if (shouldSendVideo && videoPath) {
        const videoChannelId = getVideoChannelId();
        if (videoChannelId) {
          let videoChannel = channel;
          try {
            videoChannel = await client.channels.fetch(videoChannelId);
          } catch (e) {
            console.error(
              `DISCORD_VIDEO_CHANNEL_ID: could not fetch channel, using booking channel:`,
              e.message,
            );
          }
          try {
            await videoChannel.send({
              content: !ok
                ? 'Recording from the failed booking run:'
                : dayUnavailable
                  ? `Recording of the last attempt (${BOOKING_DAY} never appeared):`
                  : `Recording from the booking run (got ${courtsBooked.length}/${courts} court${courts > 1 ? 's' : ''}):`,
              files: [videoPath],
            });
          } catch (e) {
            console.error('Failed to upload booking video:', e);
          }
        }
      }
    } finally {
      await deleteBookingVideoFile(videoPath);
    }
  } catch (e) {
    console.error('Booking job failed:', e);
  }
}

client.on('messageReactionAdd', async (reaction, user) => {
  if (user.bot) return;
  try {
    if (reaction.partial) {
      try {
        await reaction.fetch();
      } catch {
        return;
      }
    }
    if (!matchesPollEmoji(reaction)) return;

    const message = reaction.message.partial
      ? await reaction.message.fetch()
      : reaction.message;
    if (!isPollMessage(message)) return;

    await reaction.users.fetch();
    if (reaction.users.cache.has(client.user.id)) {
      await reaction.users.remove(client.user);
    }
  } catch (e) {
    console.error('messageReactionAdd (poll emoji):', e);
  }
});

client.on('messageReactionRemove', async (reaction, user) => {
  if (user.bot) return;
  try {
    if (reaction.partial) {
      try {
        await reaction.fetch();
      } catch {
        return;
      }
    }
    if (!matchesPollEmoji(reaction)) return;

    const message = reaction.message.partial
      ? await reaction.message.fetch()
      : reaction.message;
    if (!isPollMessage(message)) return;

    const fresh = await message.channel.messages.fetch(message.id);
    const r = fresh.reactions.cache.find((x) => matchesPollEmoji(x));
    if (r && r.count > 0) return;
    await fresh.react(REACTION_EMOJI);
  } catch (e) {
    console.error('messageReactionRemove (poll emoji):', e);
  }
});

client.on('messageReactionRemoveAll', async (message) => {
  try {
    if (message.partial) await message.fetch();
    if (!isPollMessage(message)) return;
    await message.react(REACTION_EMOJI);
  } catch (e) {
    console.error('messageReactionRemoveAll (poll):', e);
  }
});

client.on('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}`);

  const pollChannelId = getPollChannelId();
  if (pollChannelId) {
    if (DRY_RUN) {
      // In DRY_RUN, post a one-off poll 5 seconds from now instead of a weekly Sunday cron
      const runAt = new Date(Date.now() + 50);
      schedule.scheduleJob(runAt, async () => {
        console.log(`DRY_RUN: posting squash poll at ${runAt}`);
        try {
          const channel = await client.channels.fetch(pollChannelId);
          const pollMessage = await channel.send(POLL_TEXT);
          await pollMessage.react(REACTION_EMOJI);
          scheduleBookingForToday(channel.id, pollMessage.id);
          void runPreflightCheck();
        } catch (e) {
          console.error('DRY_RUN poll failed:', e.message);
        }
      });
      const rawBooking = (
        process.env.BOOKING_TIME || DEFAULT_BOOKING_TIME
      ).trim();
      console.log(
        `[config] DRY_RUN=true; test timings enabled (poll offset=50ms, booking offset=5000ms). BOOKING_TIME_RAW="${rawBooking}"`,
      );
    } else {
      const { hour, minute } = getPollTime();
      const pollRule = new schedule.RecurrenceRule();
      pollRule.dayOfWeek = 0; // Sunday
      pollRule.hour = hour;
      pollRule.minute = minute;
      pollRule.second = 0;
      pollRule.tz = EASTERN_TZ;
      schedule.scheduleJob(pollRule, async () => {
        console.log(
          `Sunday ${formatTime({ hour, minute })} ${EASTERN_TZ}: posting squash poll`,
        );
        try {
          const channel = await client.channels.fetch(pollChannelId);
          const pollMessage = await channel.send(POLL_TEXT);
          await pollMessage.react(REACTION_EMOJI);
          // The booking is a separate weekly job (below) that finds this poll in the
          // channel, so it survives a restart between the poll and the booking.
          void runPreflightCheck();
        } catch (e) {
          console.error('Sunday poll failed:', e.message);
          if (e.code === 50001) {
            console.error(
              '\nMissing Access (50001): The bot cannot see or use that channel. Fix:',
            );
            console.error(
              '  • Re-invite the bot with "View Channel", "Send Messages", "Read Message History", "Add Reactions".',
            );
            console.error(
              '  • In the channel, ensure the bot’s role is allowed to view and send messages.\n',
            );
          }
        }
      });
      const booking = getBookingTime();
      const bookingRule = new schedule.RecurrenceRule();
      bookingRule.dayOfWeek = 0; // Sunday, same day as the poll
      bookingRule.hour = booking.hour;
      bookingRule.minute = booking.minute;
      bookingRule.second = 0;
      bookingRule.tz = EASTERN_TZ;
      schedule.scheduleJob(bookingRule, () => {
        console.log(
          `Sunday ${formatTime(booking)} ${EASTERN_TZ}: running weekly booking`,
        );
        return runWeeklyBooking(pollChannelId);
      });

      const rawPoll = (process.env.POLL_TIME || DEFAULT_POLL_TIME).trim();
      const rawBooking = (
        process.env.BOOKING_TIME || DEFAULT_BOOKING_TIME
      ).trim();
      console.log(
        `[config] DRY_RUN=false; poll schedule=Sun ${hour}:${String(minute).padStart(2, '0')} ${EASTERN_TZ}, POLL_TIME_RAW="${rawPoll}", BOOKING_TIME_RAW="${rawBooking}"`,
      );
    }
  } else {
    console.log(
      'No DISCORD_POLL_CHANNEL_ID set; no weekly poll is currently scheduled.',
    );
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  const prefix = getCommandPrefix();
  const text = (message.content || '').trim();
  if (!text.startsWith(prefix)) return;

  const args = text.slice(prefix.length).split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();

  if (cmd === 'squash' || cmd === 'poll') {
    const pollMessage = await message.channel.send(POLL_TEXT);
    await pollMessage.react(REACTION_EMOJI);
    scheduleBookingForToday(message.channel.id, pollMessage.id);
    void runPreflightCheck();
    await message.channel.send(
      `Poll posted. React with ${REACTION_EMOJI} if you're in. Booking will run at **${formatTime(
        getBookingTime(),
      )} US Eastern** today.`,
    );
  }
});

client.login(process.env.DISCORD_BOT_TOKEN).catch((e) => {
  console.error('Login failed:', e.message);
  if (/disallowed intents/i.test(e.message)) {
    console.error(
      '\nEnable the required intents in the Discord Developer Portal:',
    );
    console.error('  1. Go to https://discord.com/developers/applications');
    console.error('  2. Select your application → Bot (left sidebar)');
    console.error(
      '  3. Under "Privileged Gateway Intents", turn ON "Message Content Intent"',
    );
    console.error('  4. Save and restart the bot.\n');
  }
  process.exit(1);
});
