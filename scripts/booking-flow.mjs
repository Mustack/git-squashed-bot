/**
 * Shared booking flow used by both the app (book-courts.mjs) and the Playwright UI test.
 * Tries courts in priority order; fills contact details from env; confirms booking.
 */

import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

dotenv.config({
  path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env'),
});

export const BOOKING_URL =
  process.env.BOOKING_URL ||
  'https://reservation.frontdesksuite.ca/rcfs/bobmacquarrie';

/** Court numbers to try in order (squash courts at Bob MacQuarrie). */
export const COURT_PRIORITY_ORDER = [1, 2, 3, 5, 7, 9];

/** Day of week to book (e.g. "Tuesday"). Override with BOOKING_DAY in .env. Also used by the bot's messages. */
export const BOOKING_DAY =
  (process.env.BOOKING_DAY || 'Tuesday').trim() || 'Tuesday';

/**
 * Time slot label to click (e.g. "8:00 p.m."). Override with BOOKING_SLOT in .env.
 * (Not BOOKING_TIME: the bot uses that for when to run the booking.)
 */
const BOOKING_SLOT = process.env.BOOKING_SLOT || '8:00 p.m.';

/** When true, don't submit the form; just navigate as if booking succeeded. */
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';
/** Optional extra delay after clicks in DRY_RUN mode (ms). Default: 2000. */
const DRY_RUN_CLICK_DELAY_MS =
  Number(process.env.DRY_RUN_CLICK_DELAY || '2000') || 0;

/**
 * How long to keep retrying when the day isn't available yet (minutes). Override with DAY_RETRY_MINUTES;
 * 0 means a single pass with no retries (used by the bot's preflight check).
 */
const DAY_RETRY_MINUTES = Number(process.env.DAY_RETRY_MINUTES ?? '60');
const DAY_RETRY_DEADLINE_MS =
  (Number.isFinite(DAY_RETRY_MINUTES) ? DAY_RETRY_MINUTES : 60) * 60 * 1000;

/** Wait and refresh when the day link is missing (ms). */
const DAY_RETRY_WAIT_MS = 3000;

/**
 * How many times to restart the flow after an error (e.g. the form submit failing), as opposed to
 * there being no availability. Override with FLOW_RETRIES.
 */
const FLOW_RETRIES = Number(process.env.FLOW_RETRIES ?? '3');
/** Pause before restarting the flow after an error (ms). */
const FLOW_RETRY_WAIT_MS = 5000;

/**
 * Contact-form pacing. The site rejected a submit (showing just "Retry") when the fields were filled
 * instantly, so type key by key and pause around each field, like a person would.
 */
const FORM_START_PAUSE_MS = 1500;
const TYPING_DELAY_MS = Number(process.env.TYPING_DELAY_MS ?? '100');
const FIELD_PAUSE_MS = 750;

/** How long to wait for the page to move on after a submit click (ms). */
const SUBMIT_TIMEOUT_MS = 15_000;
/** If the page still hasn't changed this long before SUBMIT_TIMEOUT_MS runs out, click again (ms). */
const SUBMIT_RETRY_LEAD_MS = 3_000;

/** Resolves true once the locator reaches the state, false on timeout. */
function waitForState(locator, state, timeout) {
  return locator
    .waitFor({ state, timeout })
    .then(() => true)
    .catch(() => false);
}

/**
 * Types into a field key by key, then pauses.
 * @param {import('playwright').Locator} field
 * @param {string} value
 */
async function typeSlowly(field, value) {
  await field.click();
  await field.clear();
  await field.pressSequentially(value, {
    delay: TYPING_DELAY_MS,
    timeout: 60_000,
  });
  await field.page().waitForTimeout(FIELD_PAUSE_MS);
}

/**
 * Clicks a submit button and waits for the page to change. If it hasn't changed shortly before the
 * timeout, clicks again (getButton is re-resolved, so it can match a "Retry" button the site shows
 * instead) and waits once more.
 * @param {import('playwright').Page} page
 * @param {() => import('playwright').Locator} getButton
 * @param {() => Promise<boolean>} pageChanged - waits up to the given ms for the change; true if it happened
 * @param {string} what - for logs
 * @returns {Promise<boolean>}
 */
async function submitWithRetry(page, getButton, pageChanged, what) {
  await getButton().click();
  if (await pageChanged(SUBMIT_TIMEOUT_MS - SUBMIT_RETRY_LEAD_MS)) return true;
  console.log(
    `[book-courts] Page didn't change ${
      (SUBMIT_TIMEOUT_MS - SUBMIT_RETRY_LEAD_MS) / 1000
    }s after ${what}; clicking again…`
  );
  await logPageDiagnostics(page, `before re-clicking ${what}`);
  const button = getButton();
  if (await waitForState(button, 'visible', SUBMIT_RETRY_LEAD_MS)) {
    await button.click();
  } else {
    console.log(`[book-courts] No button to re-click for ${what}.`);
  }
  return pageChanged(SUBMIT_TIMEOUT_MS);
}

/**
 * The site's phone field has a fixed +1 prefix and wants 10 digits "without hyphens";
 * strip formatting and a leading country code so any BOOKING_PHONE format works.
 */
export function normalizePhone(raw) {
  const digits = String(raw).replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1')
    ? digits.slice(1)
    : digits;
}

/**
 * Logs what the page is showing (URL, headings, validation/error messages, a text excerpt) and saves
 * a screenshot, so a failed run can be diagnosed from the server logs alone.
 * @param {import('playwright').Page} page
 * @param {string} context
 */
export async function logPageDiagnostics(page, context) {
  try {
    const info = await page.evaluate(() => {
      const visible = (el) => !!(el.offsetWidth || el.offsetHeight);
      const texts = (sel) =>
        [...document.querySelectorAll(sel)]
          .filter(visible)
          .map((el) => el.innerText.trim())
          .filter(Boolean);
      return {
        headings: texts('h1, h2, h3'),
        errors: texts(
          '.field-validation-error, .validation-summary-errors, .alert, .error, [role=alert], .text-danger'
        ),
        buttons: texts('button, input[type=submit]'),
        text: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 1500),
      };
    });
    console.log(`[book-courts] DIAG (${context}) url=${page.url()}`);
    console.log(`[book-courts] DIAG headings=${JSON.stringify(info.headings)}`);
    console.log(`[book-courts] DIAG errors=${JSON.stringify(info.errors)}`);
    console.log(`[book-courts] DIAG buttons=${JSON.stringify(info.buttons)}`);
    console.log(`[book-courts] DIAG text=${info.text}`);
    const shot = `test-results/diag-${Date.now()}.png`;
    await page.screenshot({ path: shot, fullPage: true });
    console.log(`[book-courts] DIAG screenshot=${shot}`);
  } catch (e) {
    console.error(`[book-courts] DIAG failed (${context}):`, e);
  }
}

/**
 * Runs the booking flow on the given page. Tries to book up to courtCount courts in priority order.
 * The site hides a day on a court once that court is fully booked for it, so a court missing the day is skipped.
 * If no court lists the day yet, waits 3s, refreshes, and retries for up to 1 hour.
 * @param {import('playwright').Page} page - Playwright page (from script or test)
 * @param {number} courtCount - Number of courts to book. Courts are tried in COURT_PRIORITY_ORDER; after each successful booking, continues to the next until courtCount is reached.
 * @param {{ freshPage?: () => Promise<import('playwright').Page> }} [options] - freshPage, if given, is called before each retry and the returned page is used instead (e.g. so a recording only covers the last attempt).
 * @returns {Promise<{ dayUnavailable: boolean }>}
 */
export async function runBookingFlow(page, courtCount, { freshPage } = {}) {
  const deadline = Date.now() + DAY_RETRY_DEADLINE_MS;
  const courtsToTry = [...COURT_PRIORITY_ORDER];
  const dayEscaped = BOOKING_DAY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let bookedCount = 0;
  /** @type {number[]} */
  const bookedCourts = [];
  /** Courts where the day and slot were listed but the slot was already reserved. */
  const takenCourts = new Set();
  let dayNotVisible = false;
  let flowFailures = 0;
  let retryAfterError = false;
  let attempt = 0;

  // Always make at least one pass, even when the deadline is 0.
  while (attempt === 0 || retryAfterError || Date.now() < deadline) {
    retryAfterError = false;
    if (attempt++ > 0 && freshPage) {
      page = await freshPage();
    }
    let dayFoundThisPass = false;
    try {
      console.log(
        `[book-courts] Starting booking loop. BOOKING_DAY=${BOOKING_DAY}, BOOKING_SLOT=${BOOKING_SLOT}, DRY_RUN=${DRY_RUN}, courtCount=${courtCount}, alreadyBooked=${bookedCount}`
      );
      await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
      console.log(`[book-courts] Landed on booking URL: ${BOOKING_URL}`);

      let courtIdx = 0;
      while (courtIdx < courtsToTry.length) {
        if (bookedCount >= courtCount) break;
        const courtNum = courtsToTry[courtIdx];
        if (bookedCourts.includes(courtNum)) {
          // Booked before a flow retry; don't try it again.
          courtIdx++;
          continue;
        }
        const courtLabel = `Squash - court ${courtNum}`;
        const courtLink = page.getByRole('link', { name: courtLabel });

        console.log(`[book-courts] Trying court ${courtNum} (${courtLabel})`);
        await courtLink.click();
        if (DRY_RUN) {
          await page.waitForTimeout(DRY_RUN_CLICK_DELAY_MS);
        }
        await page.waitForLoadState('networkidle');

        // Date headers are <summary class="title"> (expandable) with .header-text like
        // "Monday August 24ᵗʰ, 2026". A regex on getByRole name does not match
        // that full accessible name; match the visible header text instead.
        // isVisible() doesn't wait, so first give the date headers time to render,
        // then match on the button's own text (case-insensitive) rather than a nested element.
        await page
          .locator('.title')
          .first()
          .waitFor({ state: 'attached', timeout: 5000 })
          .catch(() => {});
        const dayRegex = new RegExp(`\\b${dayEscaped}\\b`, 'i');
        const dayOption = page
          .locator('summary.title')
          .filter({ hasText: dayRegex })
          .first();
        const dayVisible = await dayOption
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false);
        if (!dayVisible) {
          const shownDates = await page
            .locator('.title .header-text')
            .allTextContents()
            .catch(() => []);
          console.log(
            `[book-courts] ${BOOKING_DAY} not listed for court ${courtNum} (site shows: ${
              shownDates.map((d) => d.trim()).join('; ') || 'no dates'
            }); trying next court.`
          );
          await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
          courtIdx++;
          continue;
        }
        dayFoundThisPass = true;

        console.log(
          `[book-courts] Found ${BOOKING_DAY} date button, clicking it…`
        );
        await dayOption.click();
        if (DRY_RUN) {
          await page.waitForTimeout(DRY_RUN_CLICK_DELAY_MS);
        }
        await page.waitForLoadState('networkidle');

        // Time slots are buttons whose aria-label starts with the time and includes the day,
        // e.g. aria-label="8:00 p.m. Monday August 24ᵗʰ, 2026"
        const timeEscaped = BOOKING_SLOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const timeLabelRegex = new RegExp(`^${timeEscaped}\\s+${dayEscaped}`);
        console.log(
          `[book-courts] Looking for time slot starting with "${BOOKING_SLOT}"…`
        );
        const allTimeSlots = page.locator(
          'button.time-container[aria-label], a[aria-label]'
        );
        const slotCount = await allTimeSlots.count();
        let timeSlot = null;
        for (let i = 0; i < slotCount; i++) {
          const candidate = allTimeSlots.nth(i);
          const label = (await candidate.getAttribute('aria-label')) || '';
          if (timeLabelRegex.test(label)) {
            timeSlot = candidate;
            console.log(
              `[book-courts] Matched time slot aria-label="${label}" on slot index ${i}.`
            );
            break;
          }
        }
        if (!timeSlot) {
          console.log(
            `[book-courts] No time slot with aria-label matching ${timeLabelRegex} found for court ${courtNum}; trying next court.`
          );
          await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
          courtIdx++;
          continue;
        }
        const isUnavailable = await timeSlot
          .evaluate((el) => {
            const parent = el.parentElement;
            if (!parent) return false;
            return (
              parent.classList.contains('reserved') ||
              parent.getAttribute('aria-hidden') === 'true'
            );
          })
          .catch(() => false);
        if (isUnavailable) {
          console.log(
            `[book-courts] Court ${courtNum}: ${BOOKING_SLOT} is taken, trying next court.`
          );
          takenCourts.add(courtNum);
          await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
          courtIdx++;
          continue;
        }
        console.log(
          `[book-courts] Time slot appears available on court ${courtNum}, clicking it…`
        );
        await timeSlot.click();
        if (DRY_RUN) {
          await page.waitForTimeout(DRY_RUN_CLICK_DELAY_MS);
        }
        await page.waitForLoadState('networkidle');

        if (DRY_RUN) {
          // Stop at the contact form: reaching it is a successful dry run.
          await page.getByLabel(/phone number/i).waitFor();
          const slotHeading = await page
            .getByRole('heading', { name: /^Time:/ })
            .first()
            .innerText()
            .catch(() => '');
          console.log(
            `[book-courts] DRY_RUN=true: reached contact form for Squash - court ${courtNum} (${slotHeading.trim()}); not submitting.`
          );
        } else {
          console.log('[book-courts] Filling contact form with env values…');
          // Contact details from env
          const phone = process.env.BOOKING_PHONE ?? '';
          const email = process.env.BOOKING_EMAIL ?? '';
          const name = process.env.BOOKING_NAME ?? '';
          if (!phone || !email || !name) {
            throw new Error(
              'Set BOOKING_PHONE, BOOKING_EMAIL, and BOOKING_NAME in .env for the booking form.'
            );
          }

          const formStart = Date.now();
          await page.getByLabel(/phone number/i).waitFor();
          await page.waitForTimeout(FORM_START_PAUSE_MS);
          await typeSlowly(page.getByLabel(/phone number/i), normalizePhone(phone));
          await typeSlowly(page.getByLabel(/email address/i), email);
          await typeSlowly(page.getByLabel(/name/i), name);
          console.log(
            `[book-courts] Contact form filled in ${(
              (Date.now() - formStart) /
              1000
            ).toFixed(1)}s.`
          );

          console.log('[book-courts] Submitting confirmation buttons…');
          const finalButton = page.getByRole('button', {
            name: /final confirmation/i,
          });
          const reachedFinal = await submitWithRetry(
            page,
            () =>
              page
                .getByRole('button', { name: /^(confirm|retry)$/i })
                .or(page.getByRole('link', { name: /^retry$/i }))
                .first(),
            (timeout) => waitForState(finalButton, 'visible', timeout),
            `Confirm on court ${courtNum}`
          );
          if (!reachedFinal) {
            await logPageDiagnostics(page, `after Confirm on court ${courtNum}`);
            throw new Error(
              `No "Final confirmation" button after clicking Confirm on court ${courtNum}; see [book-courts] diagnostics above.`
            );
          }
          const finalized = await submitWithRetry(
            page,
            () => finalButton,
            (timeout) => waitForState(finalButton, 'hidden', timeout),
            `Final confirmation on court ${courtNum}`
          );
          if (!finalized) {
            await logPageDiagnostics(
              page,
              `after Final confirmation on court ${courtNum}`
            );
            throw new Error(
              `Page didn't change after clicking Final confirmation on court ${courtNum}; see [book-courts] diagnostics above.`
            );
          }
          await page.waitForLoadState('networkidle');
          await logPageDiagnostics(
            page,
            `after Final confirmation on court ${courtNum}`
          );

          console.log(
            `[book-courts] Booked Squash - court ${courtNum} at ${BOOKING_SLOT}`
          );
        }
        bookedCount++;
        bookedCourts.push(courtNum);

        if (bookedCount === 1) {
          const i2 = courtsToTry.indexOf(2);
          if (i2 !== -1) {
            courtsToTry.splice(i2, 1);
            courtsToTry.push(2);
            console.log(
              `[book-courts] First court booked; moved court 2 to end: [${courtsToTry.join(
                ', '
              )}]`
            );
          }
        }

        console.log(
          `[book-courts] Finished booking attempt for court ${courtNum}. bookedCount=${bookedCount}/${courtCount}`
        );
        if (bookedCount >= courtCount) {
          console.log('[book-courts] Reached requested courtCount, stopping.');
          if (DRY_RUN) {
            console.log(
              '[book-courts] DRY_RUN=true: refreshing back to start page after final booking attempt.'
            );
            await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
          }
          console.log(`[book-courts] COURTS_BOOKED=${bookedCourts.join(',')}`);
          return { dayUnavailable: false };
        }
        console.log('[book-courts] Returning to start page to try next court…');
        await page.goto(BOOKING_URL, { waitUntil: 'networkidle' });
        courtIdx++;
      }
    } catch (err) {
      // Something broke mid-flow (e.g. the contact form submit didn't go through), as opposed to
      // there being no availability: start over with a fresh page, keeping courts already booked.
      if (++flowFailures > FLOW_RETRIES) throw err;
      console.error(
        `[book-courts] Booking flow failed: ${err.message}. Retrying the flow (${flowFailures}/${FLOW_RETRIES}) in ${
          FLOW_RETRY_WAIT_MS / 1000
        }s; already booked: [${bookedCourts.join(', ')}]`
      );
      await new Promise((r) => setTimeout(r, FLOW_RETRY_WAIT_MS));
      retryAfterError = true;
      continue;
    }

    // Exited court loop: if no court listed the day we retry the while; otherwise we tried all courts
    dayNotVisible = !dayFoundThisPass;
    if (!dayNotVisible || Date.now() >= deadline) {
      break;
    }
    console.log(
      `[book-courts] ${BOOKING_DAY} not listed on any court yet, waiting ${
        DAY_RETRY_WAIT_MS / 1000
      }s and retrying...`
    );
    await page.waitForTimeout(DAY_RETRY_WAIT_MS);
  }

  const dayUnavailable = dayNotVisible;
  if (dayUnavailable) {
    console.log(
      `[book-courts] ${BOOKING_DAY} did not appear within ${DAY_RETRY_MINUTES} minute(s); reservations may not be open yet.`
    );
    console.log('[book-courts] DAY_UNAVAILABLE=1');
  } else if (bookedCount === 0) {
    console.log(
      `[book-courts] No court had ${BOOKING_SLOT} available in priority order.`
    );
  } else {
    console.log(
      `[book-courts] Booked ${bookedCount} court(s); no more had ${BOOKING_SLOT} available.`
    );
  }
  console.log(`[book-courts] SLOT_TAKEN_COURTS=${[...takenCourts].join(',')}`);
  console.log(`[book-courts] COURTS_BOOKED=${bookedCourts.join(',')}`);
  return { dayUnavailable };
}
