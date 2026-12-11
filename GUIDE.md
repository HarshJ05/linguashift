# LinguaShift: how to explain it

## In one breath
A tool for a storytelling company: paste a scene or an .srt file, and it localizes every line into Hindi, Tamil, Bengali or Marathi, checks each line with a back-translation and an AI reviewer, sends only the weak lines to a stronger model, and gives you a subtitle file back.

## Why these choices

**Why localize the whole scene in one call instead of line by line?**
Context. Whether "you" should be तुम or आप depends on who is talking to whom, and a name must be spelled the same way every time it appears. One call over the full scene keeps that consistent, and it's cheaper.

**Why back-translation?**
The person approving a Tamil subtitle often doesn't read Tamil. A *literal* back-translation shows what the line really says, including mistakes the polished version hides. The judge model also sees it, which makes its meaning score more reliable.

**Why both a judge model and rule checks?**
They catch different problems. A model is good at "this sounds stiff" or "the sarcasm is gone". Rules are reliable for things a model shrugs off: output in the wrong script, a number that changed, a lost `[laughs]` tag, or a subtitle that flashes by too fast to read.

**Why route only the hard lines to the strong model?**
Cost. Most dialogue is simple ("I'm home", "Where were you?"), and the cheap model handles it fine. Idioms, wordplay and emotional lines are where it fails. Sending only those to Gemini 3.5 Flash keeps the quality where it matters and the cost low. The page shows what the run cost next to what it would have cost with the strong model for everything.

**What if the strong model's version is worse?**
It's scored the same way, and the higher score wins. Both versions are kept, so a human can pick.

**How is reading speed measured for Indian scripts?**
Characters per second, but counted the way a reader sees them. In "किताब" the vowel signs ि and ा are separate Unicode characters, yet a reader sees three letters, not five. Counting raw characters would wrongly flag most Hindi subtitles as too fast. The limit is 17 characters per second, a common subtitle guideline.

**How does it stay inside Vercel's time limit?**
The pipeline is split into three API calls: localize, review, escalate. Each makes one to three model calls. The browser runs them in order and shows progress between them.

**What does cultural adaptation change?**
With it on: $500 becomes about ₹40,000, Thanksgiving becomes a festival the family would actually gather for, and baseball becomes cricket. The number check turns into a warning instead of an error, because a changed number is expected. With it off, references are only translated.

## Numbers to remember
- 4 target languages, 2 source languages (English and Hindi)
- Scores: meaning, tone and fluency, 1–5 each; a line passes at 4 or more on all three
- Up to 60 lines per run; subtitles limited to 17 characters per second and 2 rows of 42 characters
- Models: Gemini 3.5 Flash-Lite (cheap) and Gemini 3.5 Flash (strong), each with a fallback model. Every model call has a 20 s limit and each request a 50 s budget, so nothing hits Vercel's 60 s cut-off; a model that times out is skipped for the next one
- Tests run with a scripted fake model, so CI needs no API key

## Ideas for next steps
- Glossary memory per show, so character names and catchphrases carry across episodes
- Voice: send the final lines to a text-to-speech model for a rough dub
- Human review feedback saved as examples to improve the prompts
