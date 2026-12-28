// Address-style only: the message must START with "bot" (optionally after a greeting
// like "hey"/"ok"/"yo"), or contain an explicit "@bot". Talking *about* the bot
// ("what should the bot do?") doesn't trigger it.
export const TRIGGER = new RegExp(
  process.env.BOT_TRIGGER ?? String.raw`^\s*(?:(?:hey|hi|yo|ok|okay|ay|aye|so|um|oh)[\s,!.]+)?@?bot\b|(?:^|[^\w@])@bot\b`,
  "i",
);
