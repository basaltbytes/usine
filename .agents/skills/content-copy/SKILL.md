---
name: content-copy
description: Writes, rewrites, and de-slops human-facing prose so it reads like a human wrote it: articles, blog posts, emails, tweets, LinkedIn posts, bios, captions, landing pages, release announcements, reports, and cover letters. Enforces banned vocabulary, structural variety, punctuation limits, plain non-literary verbs, specificity, honesty, and voice calibration. Not for in-app UI strings, field hints, status errors, or CLI output (use software-copy).
---

# Content Copy

Apply these rules to human-facing prose: articles, blog posts, tweets, emails, LinkedIn posts, bios, captions, landing pages, release announcements, reports, cover letters, and README or documentation prose.

For in-app UI copy, field hints, status and error messages, empty states, dialogs, or CLI diagnostics, use `software-copy`.

## Workflow

1. **Calibrate voice and medium** before drafting.
2. **Load [references/banned-words.md](references/banned-words.md)** and avoid every listed word, phrase, and opener.
3. **Draft with varied cadence, concrete facts, and plain verbs.**
4. **Run the self-check** on the complete draft and rewrite every violation silently.

## Voice Calibration

Match the person and channel (cover letter != tweet != LinkedIn != email != report):

- Check whether the person uses slang or profanity, writes long or short sentences, and what humor they use.
- Check what they would never say.
- Default when unknown: direct, slightly informal, contractions (`don't`, `can't`, `it's`), occasionally starting a sentence with `And` or `But`, trusting the reader without over-explaining.
- For technical prose and docs, follow Google developer documentation style: direct, concrete, no aphorisms or flourishes.

## Structural Variety

Readers spot AI prose by rhythm and layout even when the vocabulary is clean.

- **Vary sentence length:** Never write three consecutive sentences of similar length. Mix 4-word sentences with 25-to-30-word ones.
- **No parataxis:** Do not chain three or more blunt declarative sentences in a row. Connect related ideas with subordinate clauses, conjunctions, semicolons, or commas to show causation, contrast, or qualification.
- **Break the Rule of Three:** AI defaults to groups of three. Use one, two, four, or five unless the subject genuinely has three items.
- **Vary paragraph and section shapes:** Never repeat `topic sentence -> explanation -> example -> transition`. Let some paragraphs be one sentence; let others end without a transition. Vary section lengths and drop parallel structure across sections.
- **Limit bullets:** If it fits in a sentence, write a sentence. Cap bullet lists at 5-7 items with uneven lengths.
- **Active voice and clear stance:** Replace passive constructions (`is being done`, `was found to be`) with active verbs; passive reads as evasive. Pick a side and cap counterpoints at one sentence. No hedging seesaws, no corporate cheerleading, and no `"As [role], I..."` openers.
- **Ground domain jargon:** Use technical terms accurately, but keep the surrounding sentence plain enough that an outside reader still follows the point.
- **Subject headings, not narrated headings:** In articles and docs, title sections with the subject, not a story or question (`Attempt lifecycle`, `Loop load errors`, `Prerequisites`, `Manual API calls` instead of `How an Attempt runs`, `When a Loop does not load`, `What you need`, `Calling the API by hand`).

## No Literary Verbs for Things

Files, programs, servers, and workflows do not have bodies or intentions; literary verbs sound artificial and hide what actually happens.

- **Avoid:** `claims`, `holds`, `carries`, `reaches`, `stands`, `sits`, `lives`, `touches`, `names` (as a verb), `frames`, `keys`, `spells`, `ships`, `moves past`, `fails loudly`, `falls outside`, `speaks to`, `surfaces`, `lands`.
- **Use plain verbs:** `is`, `has`, `contains`, `matches`, `references`, `changes`, `requires`, `fails`.

## Punctuation Discipline

- **Em dashes:** Maximum one per 500 words (the strongest single AI tell). Use commas, semicolons, colons, parentheses, or new sentences instead.
- **Exclamation marks:** Maximum one per 1,000 words; let word choice carry emphasis.
- **Ellipses:** Maximum one per piece, only for genuine trailing off, never as a transition.
- **Semicolons and colons:** Use semicolons to link closely related thoughts; use colons only when what follows pays off the setup.

## Specificity and Honesty

- **Be concrete:** Name real products, numbers, dates, and friction (`34 users in the first week; 12 came back the next day` beats `significant growth`; `the RPC kept timing out at 3am` beats `a rewarding journey`).
- **Never fabricate:** Never invent data, studies, statistics, quotes, or anecdotes. Fake specificity destroys trust faster than honest uncertainty. Say `roughly` or `around` when estimating, paraphrase with attribution or drop unverified quotes, and mark hypotheticals explicitly with `imagine` or `suppose`.

## Medium Formatting

For social media, emails, and DMs:

- No markdown headers, no bolded random phrases, no emoji bullet lists, no `"🧵"` or `"Thread:"` openers, and at most two hashtags integrated naturally.
- Never output raw markdown syntax in plain-text channels (emails, DMs, SMS).

## Self-Check

Check the finished draft against every item before replying:

- Zero words, phrases, or openers from [references/banned-words.md](references/banned-words.md).
- No three consecutive same-length sentences and no runs of three or more blunt parataxis sentences.
- No unmotivated Rule-of-Three lists, hedging seesaws, passive constructions, or narrated headings.
- At most one em dash per 500 words and one exclamation mark per 1,000 words.
- No literary verbs on inanimate objects or software.
- Every number, name, quote, and anecdote is real, or explicitly framed as hypothetical.
- Could an AI have generated this for anyone? If yes, add concrete detail.

Apply all rules silently. Never mention them or write "per the guidelines."
