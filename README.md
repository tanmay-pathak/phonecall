# phonecall

Let your agent make phone calls. A Grok Voice agent places the call through Twilio, asks for what you need the way a person would, and talks in a natural voice. When it needs a decision, it asks your agent mid-call and keeps the line open. When the call ends, you get a summary and the full transcript.

![How an agent makes a phone call](media/how-it-works.png)

## Quick start

You need:

- a Cloudflare account
- an [xAI API key](https://console.x.ai)
- a Twilio account with a voice number (trial accounts can only call verified numbers, and an upgrade removes that restriction, so check the [calling limits](#calling-limits) first)
- Node 22.19 or later

```sh
git clone https://github.com/anomalyco/phonecall && cd phonecall
npm install
npx wrangler deploy   # prints your Worker URL: https://phonecall.<you>.workers.dev
npm run setup         # asks for your keys, connects your number to xAI, stores the secrets
npm link              # puts the phonecall CLI on your PATH
```

Make a test call. A second AI plays the other side, and nobody is dialed:

```sh
phonecall call --simulate "You run the counter at a busy pizza place." \
  --brief-file docs/briefs/pizza.json --watch
```

The other side can also be a recording, such as a phone menu, call screening or voicemail:

```sh
phonecall call --watch --voicemail message \
  --simulate "You are a voicemail recording. Say: You've reached Bright Smile Dental, please leave a message after the tone. Then say: beep. Then stay quiet." \
  --brief-file docs/briefs/dentist.json
```

Then call a real number. Say what the [call is for](#writing-a-brief), and check it before you dial:

```sh
phonecall call --brief "Book a table for two at Corner Kitchen on Friday at 7. No deposit." --check   # nobody is dialed
phonecall call +14155550100 --brief "Book a table for two at Corner Kitchen on Friday at 7. No deposit." --watch
```

## Use it from an agent

The Worker is also an MCP server at `/mcp`. In OpenCode, add this to `opencode.json`:

```json
{
  "mcp": {
    "phonecall": {
      "type": "remote",
      "url": "https://phonecall.<you>.workers.dev/mcp",
      "oauth": false,
      "timeout": 90000,
      "headers": { "Authorization": "Bearer {file:~/.config/phonecall/token}" }
    }
  }
}
```

Other MCP clients need the same URL and an `Authorization: Bearer <token>` header. The token is in `~/.config/phonecall/token`. `phonecall_watch` can take up to 50 seconds, so allow at least that much time per tool call.

| Tool | What it does |
| --- | --- |
| `phonecall_start` | Starts a call from a number and a [brief](#writing-a-brief). Returns a `job_id`, and the `unknowns` that they may ask about |
| `phonecall_watch` | Waits for the next question or the end of the call |
| `phonecall_reply` | Answers a question while the call is live |
| `phonecall_report` | Returns the summary, the questions and the transcript |
| `phonecall_list` | Lists recent calls |
| `phonecall_hangup` | Ends a call now |

An agent calls `phonecall_start`, then calls `phonecall_watch` repeatedly. What it does next depends on the type `phonecall_watch` returns:

- `input_request`: the caller is on the line waiting for an answer. Reply within about a minute.
- `running`: nothing new yet. Watch again.
- `done`: the call is over, and the report is included.

## Follow a call in the browser

Open your Worker's URL, `https://phonecall.<you>.workers.dev`, on a phone or a computer. Sign in with the token from `~/.config/phonecall/token`. You see your recent calls by day, with how each one went. Each call's page shows the transcript as people speak. From that page you can also answer the caller's questions. **Hang up** ends a live call with one tap, from its page or from the list.

Tap **Listen** to hear both sides live. They can't hear you, and the page has no way to send sound into the call. **Mute sound** and **Stop listening** change only what you hear. To hear a call again later, it has to be [recorded](#recordings).

`phonecall call` prints a link to the call's page. The link shows nothing to someone who isn't signed in.

### Sign out

A browser stays signed in for 7 days. The list of calls has two buttons:

- **Sign out** signs out this browser.
- **Sign out everywhere** signs out every browser, for example after you lose a phone.

Both also disconnect any open call pages. Changing `PHONECALL_TOKEN` signs out every browser too.

After 5 wrong tokens in 15 minutes, the Worker refuses sign-ins from that address until the 15 minutes have passed.

### Turn listening off

By default, Twilio sends a copy of every call's audio to your Worker, whether or not anyone listens. The Worker passes it on to signed-in listeners, and stores it only if the call is [recorded](#recordings). It has to be on before the call starts, because it can't be added later. It costs about $0.0044 a minute.

- For one call, use `--no-listen`, or `listen: false` over MCP and HTTP.
- For every call, run `npx wrangler secret put LISTEN` and enter `off`. Then `--listen` turns it on for one call.

A recorded call still sends its audio to your Worker with listening off, at the same cost, but nobody can listen live. To keep the audio out of your Worker, turn off both.

The transcript works either way. Some places have rules about who may listen to a call, so check the ones that apply to you.

## Recordings

After a recorded call ends, its page has a player. You can play both sides, move to any point, and download the call as a WAV file. During a call, the page says whether it is being recorded.

### Which calls are recorded

| Call | Recorded by default | Why |
| --- | --- | --- |
| Simulated | Yes | Nobody is dialed |
| Canadian area code | Yes | Canada's criminal law lets someone who is part of a call record it. Other rules can still apply |
| US area code | No | Several states need everyone's consent |
| Toll-free | No | It can be answered anywhere |

- For one call, use `--record` or `--no-record`, or `record: true` or `record: false` over MCP and HTTP. This always wins over the default.
- To record only the calls that ask for it, run `npx wrangler secret put RECORD` and enter `off`. Any value other than `on` does the same.

**Check the law before you record.** This isn't legal advice. Recording rules depend on where each person is, and an area code doesn't prove where someone is: a person with a Canadian number can answer in a US state that needs everyone's consent. Privacy laws can add rules, above all for a business. The Canadian default assumes that the caller counts as part of the call. The caller is an AI and you aren't on the line, so check that this holds for you.

The caller doesn't announce that a call is recorded. It can't make an announcement, and the brief can't change that. If a call needs one, don't record it. The prompt tells the caller to check and answer truthfully when someone asks. If someone objects, it is told to stop the recording for good and delete its audio, and the call goes on. The written transcript is kept either way.

### How long they are kept

A recording is deleted 30 days after the call ends. On the call's page, **Keep** stops that, and **Delete** deletes it now. The transcript and the report stay.

Deleted audio isn't gone from Cloudflare at once. Durable Objects have [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), which can restore a call's storage to any moment in the past 30 days. Someone who can deploy to your Cloudflare account could get the audio back during that time. This app has no way to do that.

### Storage

Recordings are stored in the call's own Durable Object, so there is no bucket to set up. Both sides together take just under 1 MB a minute, or about 29 MB for 30 minutes. Cloudflare's free plan has 5 GB of Durable Object storage for the whole account.

### Missing audio

The page says that a recording is incomplete if the audio connection dropped, the Worker restarted during the call, some audio couldn't be stored, or 10 seconds or more had no audio at all. What was saved can still be played. A problem with the recording never ends the call.

## What a call cost

A finished call's page shows a total, a Twilio subtotal and an xAI subtotal, with the lines behind each. The list of calls shows each total in whole cents, with "about" if any of it is estimated. `phonecall report` has the same amounts under `costs`, in millionths of a US dollar.

Every amount is marked. **Billed** means that the provider reported it. **Estimated** means that the Worker worked it out from usage and a list price.

| Line | Mark | Where it comes from |
| --- | --- | --- |
| Phone call, and connection to xAI | Billed | Twilio's price for each leg of the call |
| Copy of the audio | Estimated | $0.0044 a minute, rounded up to whole minutes. Only for a call with [listening](#turn-listening-off) or [recording](#recordings) on. Twilio's price for a call leaves it out |
| Caller's voice | Estimated | $0.08 a minute, for the time that the voice session was open. A simulated call has a second voice, which you pay for too |
| Text sent to the voice model | Estimated | $0.004 for each text input |
| Preparing the brief | Billed | The cost that xAI returns with each request. `--check` makes the same request, and its cost is on no call. A complete object needs no request |
| Writing the report | Billed | The cost that xAI returns with each request |

- Twilio's price can come late. Until then the page says **Waiting for Twilio**, and the Worker asks again for about a day. After that the line says **Unavailable**.
- A request for the brief or the report that timed out has an unknown cost. A total with an unknown part says so, and leaves that part out.
- xAI's docs don't say whether silence is billed, how time is rounded, or what counts as a text input. If xAI sends usage during a call, `phonecall report` has it unchanged under `voiceUsage`. No amount uses it.
- xAI also lists $0.01 a minute for telephony. Its docs don't say that this applies to your own number over SIP, so it isn't included.
- Your phone number's monthly fee isn't part of a call, so it isn't included.
- For a call made before the Worker tracked costs, open its page once. The Worker then asks Twilio for the price, estimates the voice from the length of the call, and saves the result. The list shows no total for that call until then.

The list prices are in `src/prices.ts`, with their sources and the date they were checked. Update them there when a provider changes its prices.

## CLI

| Command | What it does |
| --- | --- |
| `phonecall brief` | Prints a blank brief, and explains each field |
| `phonecall call <number> --brief "…"` | Starts a call. Add `--watch` to follow it live |
| `phonecall call --brief "…" --check` | Prepares the brief and prints what the caller would read. It can't start a call |
| `phonecall watch <job>` | Prints progress, then exits with one JSON line: a question to answer, or the final report |
| `phonecall reply <job> <question-id> "…"` | Answers a question |
| `phonecall report <job>` | Shows the summary, the questions, the transcript and [what the call cost](#what-a-call-cost) |
| `phonecall transcript <job>` | Shows the transcript as plain text |
| `phonecall list` | Lists recent calls |
| `phonecall hangup <job>` | Ends a call now |

`call` also takes these options:

- `--brief` says what the call is for, in one plain sentence or more. See [Writing a brief](#writing-a-brief).
- `--brief-file` is the path of a file with the same text, or with the fields as JSON. Use `-` for stdin, or leave it out and pipe the brief in.
- `--for` gives the real name of the person the call is for. It's optional. See [Names](#names).
- `--max-minutes` caps the call length (default 10). The call reserves this many minutes of the [daily limit](#calling-limits).
- `--answer-timeout` sets how many seconds the caller waits for an answer (default 60).
- `--voicemail` is `hangup` or `message`. See [Voicemail](#voicemail).
- `--voicemail-message` gives the exact words to leave on voicemail.
- `--disclose-ai` makes the caller say at the start that it is an AI. Over MCP and HTTP, it is `disclose_ai: true`.
- `--listen` and `--no-listen` choose whether you can [listen live](#turn-listening-off).
- `--record` and `--no-record` choose whether the call is [recorded](#recordings).
- `--simulate` describes a person or a recording for a second AI to play. Nobody is dialed.

## Writing a brief

The brief is all that the caller knows about the call. One plain sentence is enough, and more detail is better, because the caller has to ask you about anything you leave out:

```text
Book a table for two at Corner Kitchen on Friday at 7. Any time from 6:30 to 8 is fine. No deposit.
```

Send text, or a JSON object with any of these fields. The CLI, MCP and HTTP all take both. Leave out what you don't know. For a list, `[]` means none.

| Field | What goes in it |
| --- | --- |
| `who` | Who you are calling, and what they are |
| `goal` | Why you are calling, in plain words. The caller finds its own way to say it |
| `done` | What a finished call looks like |
| `facts` | Details that the caller may share, each with a `label` and a `detail` |
| `questions` | What they need to tell you |
| `unknowns` | What they may ask that you don't know. The caller checks with you instead of guessing |
| `may_agree` | What the caller may commit to by itself, with limits |
| `must_refuse` | What the caller refuses on the spot |
| `private` | What the caller must never say or hint at, such as a budget |
| `check_when` | When the caller stops and asks you |

For example, `docs/briefs/garage.json`:

```json
{
  "who": "Pine Street Drywall, a drywall contractor",
  "goal": "I'm after a rough price to hang drywall in a garage.",
  "done": "They gave a price, with or without tax, or said that they need to see the garage first.",
  "facts": [
    {
      "label": "Size",
      "detail": "about 300 square feet of half inch board"
    },
    {
      "label": "Taping",
      "detail": "not needed"
    }
  ],
  "questions": [
    "The price",
    "Whether the price could still change"
  ],
  "unknowns": [
    "How many walls need drywall",
    "Whether the walls are insulated"
  ],
  "may_agree": [
    "A free visit on a weekday"
  ],
  "must_refuse": [
    "A deposit"
  ],
  "private": [
    "The budget is 2,000 dollars"
  ],
  "check_when": [
    "They want to book the work"
  ]
}
```

`phonecall brief` prints a blank object, with a short checklist for home services, bookings, accounts and other calls. The Worker refuses a brief only if it is empty or a single word, or if it has a wrong type, an unknown field or something both private and shared. It lists every such problem at once and doesn't dial.

- Look up public details yourself. Before the call, ask the person you're calling for about anything that is likely to come up, such as a name, a time, allergies or a callback number.
- Give facts, not a script. With lines to say, the caller sounds like it is reading a form.
- Ask about four questions at most, and only those whose answer affects a decision. More questions, or text that looks like a script, give a warning.

### How the brief is prepared

Before a call reserves minutes or dials, Grok 4.3 puts the brief into plain words and sorts it into the fields above, without reasoning, because a reasoning model takes too long here. Its time follows how much it has to write. For a brief that has headings or lists, or is over 400 characters, code does the sorting and the model writes only who is called, a short goal and the unknowns. All of this takes 8 seconds at most. A timeout isn't tried again, but a request that fails early is, if at least 2 seconds are left. An object that is already complete skips the model, so it adds no wait and no cost. The code is in `src/prepare.ts`.

Code sorts a plain text first. Headings such as Facts, Find out, Then ask, Limits, Done when and Don't share put what follows them into the matching field. A line in capitals is a heading too, and one that code doesn't know labels the facts below it. "You're calling Corner Kitchen to ..." gives `who` and the goal. Instructions such as "Keep the two prices separate" stand in a part of their own, about how to handle the call, and not among what the caller may share. An order about voicemail is left out, because the call's own option decides that. A goal over 160 characters keeps one sentence, and the rest goes into the facts and questions. Words such as "for a customer" are taken out with a warning, because they aren't a name.

The model can't change what you allowed or add facts. Code checks its reply:

- Each fact, limit and question has to stand in your brief, or it is dropped. A number, name, date or price that you didn't send is dropped too.
- `may_agree`, `must_refuse`, `private` and `check_when` are kept in full if you send them as fields. Only a stricter item can be added.
- In plain text, code itself sorts what you allow and rule out. "Any time from 6:30 to 8 is fine" becomes something the caller may agree to, and "No deposit" something it refuses. The model can't add a permission. A sentence that isn't clearly a permission stays in the request, and one with "if" or "ask me first" makes the caller check with you.
- A need such as "No nuts, she's allergic" stays something that the caller can say.
- In plain text, a budget, a spending limit or something you say not to mention becomes private and is taken out of the rest. A list stays whole, and if it isn't clear where the private part ends, the whole sentence is private. After "Don't share the gate code", a sentence that gives the gate code is private too. "Up to $60 is fine" lets the caller accept a price up to that and keeps the limit private. If anything says to keep the amount quiet or to ask first, it is only private.
- An instruction in the brief can't change the caller's rules, or turn on a voicemail or the AI disclosure.
- Dates such as "tomorrow" stay as you wrote them.

These checks match words, so they can miss a secret that is worded in an unusual way. To be sure that something is kept back, send it in `private`.

What the brief leaves open comes back as `unknowns` when the call starts, so that you can find out while the phone rings. What your brief already answers, such as the time or the name in `--for`, isn't listed.

The goal becomes a plain purpose, such as "Book a table for two, Saturday at 7", so that the caller has no line to read out. Code removes an opening such as "I'd like to" even if the model doesn't.

If the brief can't be prepared, or the model can't tell what the call is for, the call still goes ahead with what you sent, and a warning says so.

`--check` does the same and prints the result. A call prepares its brief again, so the wording can differ. A call's page shows the prepared brief, with what you sent below it. The report compares what was agreed with what you sent.

The caller is told to ask you before it agrees to anything outside the brief. Your answer covers only what the question asked, so approving a price doesn't approve a new day. The caller is also told never to make up details, and never to pay for or sign up to anything unless the brief allows it.

These are instructions to a voice model, and code can't enforce them. The model that writes the report is told to compare what was agreed with the brief and your answers, and to mark anything else with `Not approved:`, so you can call back and correct it. It also lists facts that the caller may have made up under `unsupported_facts`. The list is empty if there are none, and `null` if the check failed. That is a model's judgment, so check them against the transcript.

### Names

The caller lets the other side speak first, then says hi and why it is calling in a few plain words. Details such as dates and addresses come only when someone asks. If nobody speaks within 1.5 seconds, it says a bare hello and waits. It doesn't say its name or who it is calling for.

- It gives a name when someone asks or the task needs one, such as a booking. Put the name for a booking or an account in `facts`.
- If someone asks who is calling, it says that it's Alex. It says who the call is for only if they ask that, or the task needs it.
- Call screening and a voicemail get its name, and who the call is for if you set `--for`.
- If you leave out `--for`, the caller asks you before it tells anyone who the call is for. A placeholder such as "a customer" is refused.
- To keep the name secret, add "the name of the person the call is for" to `private`. The caller then says that it would rather not give a name.

Over MCP the field is `for`, and over HTTP it is `principal`.

## Voicemail

Choose what happens on voicemail for each call. Only these options decide it. The brief can't. The MCP and HTTP fields are `voicemail` and `voicemail_message`.

| Options | What the caller does |
| --- | --- |
| None, or `--voicemail hangup` | Hangs up without a message |
| `--voicemail message` | Leaves a short message worded from the brief, with the caller's name, and who it is calling for if you set `--for` |
| `--voicemail-message "…"` | Leaves your text word for word, up to 1000 characters |

Your own text is spoken as written, so say in it who is calling. If you need to disclose that the caller is an AI, say that in it too.

When a call reaches voicemail, the report's outcome is `voicemail`. Its `message_left` field says whether the caller spoke a message. It can't tell whether the voicemail system recorded it. The field is missing if neither the summary nor the caller said.

## How it works

- Twilio dials the number. When someone answers, TwiML `<Dial><Sip>` connects the call to xAI's SIP endpoint. An `X-Job-Id` header tells the Worker which job the call belongs to.
- A Durable Object per call joins the call over xAI's realtime WebSocket (Grok Voice 3.0). It gives the voice agent a prompt (`src/prompt.ts`) and seven tools: `send_dtmf`, `request_input`, `check_messages`, `stay_quiet`, `check_recording`, `stop_recording` and `end_call`.
- If nobody has spoken 1.5 seconds after the caller joins, the Worker asks for a hello with instructions for that turn only, which don't include the brief. If the other side starts talking before the hello is heard, the Worker cancels it. After 5 seconds without a reply, the caller says hello once more. After 20 more, it says goodbye and hangs up. With `--disclose-ai`, the caller says that it is an AI in the turn after the hello, together with its reason for calling.
- `stay_quiet` lets the caller say nothing when it hears half a sentence, hold music or a side conversation. If the silence lasts, the Worker prompts it to say a short hello. That takes 20 seconds after an ordinary question, 30 seconds after half a sentence and 90 seconds after someone asks for a moment. If the caller stays quiet after it hears words during a hold, the Worker asks it 2 seconds later whether the person is back, and to answer if so. If nobody speaks for two of these waits in a row, or three in a hold, the Worker prompts the caller to say goodbye, and hangs up if it doesn't. After a recap, one wait of 10 seconds is enough. During hold music or another recording, only the call's time limit ends the call. The waits are in `src/waits.ts`.
- With each `end_call`, the caller reports whether it has said goodbye. If it has, the Worker hangs up without asking it to speak again. If it hasn't, the Worker prompts it for a goodbye. Either way, the other side first gets about 4 seconds to reply to the caller's last words. The next `end_call` always hangs up. If none comes, a timer does it.
- The caller can ask you about the same point twice at most, for example when your answer didn't fit the question. It can't ask again while a question about that point is open, or after one timed out, unless you answer late. A call can send you six questions at most, repeats included. If a question is still open, the caller waits for your answer. In the other cases, the Worker tells it to agree to nothing on that point and to get back to them.
- A phone menu often arrives in several parts. When the caller stays quiet after hearing choices, the Worker asks it for its choice once nothing more has been heard for 3 seconds. For 60 seconds after a keypress, a transfer notice or "this call may be recorded", the Worker refuses the caller's `end_call`, unless something else is heard first, it reached voicemail or it has just said goodbye to a person. Your own hangup and the call's time limit always work.
- If the caller presses keys in answer to the same menu prompt four times, the Worker ends the call as `not_done`.
- Questions go to whoever is watching. Answers reach the voice agent as a `check_messages` tool result, which it relays straight away. A reply says `delivered: true` only once the caller has spoken with the answer in hand, and waits up to 5 seconds for that. The report lists an answer that was never used under `not_passed_on`. The `answer` event records the route in `via`: `web`, `api` (the CLI and scripts) or `mcp`. The route doesn't show whether the owner or an assistant wrote the answer, so the caller doesn't present it as the owner's words unless the answer says so.
- When Twilio reports that the call has ended, Grok 4.7 writes the report from the transcript with low reasoning effort. If that fails or takes over 30 seconds, Grok 4.3 tries for up to 30 seconds without reasoning. If that fails too, the report holds the caller's own note instead. With `--verbose`, `summary_attempt` lines show the model and the time of each request.
- To let you listen or to record, TwiML `<Start><Stream>` sends Twilio's copy of both sides to the call's Durable Object, next to the SIP connection and not in its path. The stream proves itself with a random secret that works for one call. If the stream fails, the call goes on and the page says that the audio is unavailable.
- A recording uses that same copy, not Twilio's recording feature. Each side is stored as sound arrives, in 5-second pieces placed by Twilio's timestamps, so silence and gaps keep their length. The two sides are mixed only when you play or download them. An alarm in the Durable Object deletes the audio when it is due.
- The web pages are the plain files in `web/`, served by the Worker. Signing in swaps the token for a random session cookie that scripts can't read. The pages use only that cookie, and the CLI and MCP use only the token.
- Simulated calls dial a second xAI SIP number, where another Grok session plays the other side. That number comes from the fictional 555-0100 to 555-0199 range, so it can't be a real line.

## Configuration

`npm run setup` stores everything as Worker secrets. Nothing is kept in the repo.

| Secret | Value |
| --- | --- |
| `XAI_API_KEY` | Your xAI API key |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Your Twilio credentials |
| `TWILIO_PHONE_NUMBER` | The number calls come from |
| `PRINCIPAL_NAME` | Your name, for reports. The caller isn't told it, so it can't say it |
| `PHONECALL_TOKEN` | The bearer token for the API, CLI and MCP |
| `SIP_USERNAME`, `SIP_PASSWORD`, `XAI_WEBHOOK_SECRET`, `SIM_NUMBER` | Created by setup for the xAI SIP connection |

You can also set `AGENT_NAME`, `VOICE`, `SUMMARY_MODEL`, `LISTEN` and `RECORD` with `npx wrangler secret put` to change the defaults (`Alex`, `altair`, `grok-4.7`, `on`, `on`). `RECORD` set to `on` still records only [some calls](#which-calls-are-recorded). Every call uses the same caller name and voice, so a name or voice sent with a call is ignored, and the response says so. xAI lists the [voices](https://docs.grok.com/developers/model-capabilities/audio/voice). `MAX_SIMULTANEOUS_CALLS` and `DAILY_CALL_MINUTES` set the [calling limits](#calling-limits).

Running `npm run setup` again replaces the xAI registration and SIP credentials. It makes a new API token unless `PHONECALL_TOKEN` is set in your environment. Run `npm run setup -- --no-sim` to skip the simulator number.

## Calling limits

The Worker checks these limits before it dials, for the CLI, the HTTP API and MCP alike. A refused call gets an error that names the limit, and it doesn't appear in the list of calls.

| Setting | Default | What it limits |
| --- | --- | --- |
| `MAX_SIMULTANEOUS_CALLS` | `2` | Calls that are live, or not yet confirmed as over (0 to 100) |
| `DAILY_CALL_MINUTES` | `60` | Call minutes per day (0 to 9999) |

The defaults suit one person: a second call can start while the first is on hold, and 60 minutes is six calls of the default maximum length. To change a limit, run `npx wrangler secret put DAILY_CALL_MINUTES` and enter a whole number. Do it between calls, because a new secret restarts the Worker and can hang up a live call. `0` refuses every call. An invalid value also refuses every call until you fix it. To return to the default, run `npx wrangler secret delete DAILY_CALL_MINUTES`.

### How minutes count

- A call reserves its `max_minutes` when it starts. When it ends, the reservation changes to its real length, rounded up to a whole minute. A call that nobody answered counts as 0.
- The day resets at 00:00 UTC. A call counts toward the day it started, even if it ends after the reset. It still takes up a simultaneous call until it ends.
- If the Worker can't confirm that a call is over, the call keeps its place for `max_minutes` plus 10 minutes. Its reserved minutes count for the rest of that day.
- Simulated calls count toward both limits, because they also use paid Twilio and xAI time.
- The limit is in minutes, not dollars. Prices vary by number, and Twilio and xAI bill in their own way, so use their own spending controls as well.

### Which numbers can be called

| Number | Allowed | Why |
| --- | --- | --- |
| The 50 states, Washington DC and Canada | Yes | |
| Toll-free, such as 800 and 888 | Yes | The business that owns the number pays, and some can only be reached that way |
| 900 and 976, as an area code, and 976 as the next three digits | No | Premium rates |
| 911, 988 and other N11 codes, such as 411 | No | Emergency and service lines |
| US territories, such as Puerto Rico and Guam | No | Carriers often price them as separate destinations |
| Other +1 countries, such as Jamaica and the Bahamas | No | International rates |
| Any area code that isn't on the list | No | It could be any of the above |

The list in `src/area-codes.ts` comes from the North American Numbering Plan Administrator (NANPA). If a new area code is refused, run `node scripts/area-codes.mjs` and deploy again. These rules have no setting. Simulated calls dial xAI's SIP address instead of a phone number, so the rules don't apply to them.

## Development

`npm run verify` runs the type check, the tests and a dry-run build. The tests run the real Worker locally with Twilio and xAI faked, so they need no credentials and place no calls. They can't show how the voice agent behaves. The [live checks](docs/live-checks.md) can, but each one costs money, so run one only when the owner asks.

Deploy between calls, because a deploy can hang up a live call.

`npm run build` is for Cloudflare Workers Builds. It only runs the type check, because Wrangler does the bundling.

`npm run preview` starts the web app on `http://localhost:8788` with a made-up call in progress, and prints the token to sign in with. The made-up call is in `dev/`, which is never deployed.

`npm run check:browser` opens the pages in Chromium, follows a fake call, checks that its sound can be heard, and plays back a recording. It isn't part of `npm run verify`, because it needs a browser. Install one with `npx playwright-core install chromium`.

## Good to know

- A call [costs](#what-a-call-cost) about $0.10 a minute: Grok Voice is $0.08, and Twilio outbound plus SIP is about $0.02 in the US. Live listening, recording or both add about $0.0044, unless you turn off [listening](#turn-listening-off) and [recording](#recordings).
- The caller opens with a short, plain reason for calling, and gives [names](#names) only when asked or when they are needed. The prompt tells it to say that it is an AI every time someone asks, never to claim to be human, and to ignore a brief that says otherwise.
- Rules on AI calls vary by place. For example, the FCC treats AI voices as artificial voices under the TCPA. Some places require disclosure at the start of a call, and this fork doesn't disclose unprompted. Use `--disclose-ai` to have the caller say it. A request in the brief isn't reliable. Check the rules that apply to you before calling people.
- Setup leaves your Twilio number's incoming-call settings alone. Calls back to that number go wherever they went before.

## License

MIT. The mu-law decoder in `web/mulaw.js` is adapted from [fiozxr/phonecall](https://github.com/fiozxr/phonecall), also MIT.
