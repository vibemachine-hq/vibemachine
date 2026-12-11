# VM-1521 source excerpts

Retrieved 2026-12-10 (UTC) with curl, HTML converted to text. Short excerpts for verification only; the pages are
Google's. No CLI was run and no provider was called.

## Antigravity Additional Terms (https://antigravity.google/terms)

```
 Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using 
entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party 
software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity 
runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference 
backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the 
unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user 
interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the 
Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as 
custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations 
may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact 
on your broader Google account.
```

## Antigravity FAQ, current (https://antigravity.google/docs/faq)

```
 Yes, running the unmodified Antigravity CLI in headless mode ( agy -p )—including calling it as a tool or subagent 
from another harness—is permitted under our Terms of Service . However, repurposing the Antigravity harness as a 
raw model proxy for an external agent loop or sharing, pooling, or reselling individual entitlements across multiple 
users is not permitted.
```

## Antigravity FAQ, Web Archive 20261130051620 (before the change)

```
 Antigravity CLI headless mode ( agy -p ) is intended for direct scripting and CI workflows. Wrapping agy inside 
third-party coding agents or applications, or automating account rotation, is not supported under consumer plans.
```

## Antigravity FAQ, Web Archive 20261201050611 (after the change)

```
 Yes, running the unmodified Antigravity CLI in headless mode ( agy -p )—including calling it as a tool or subagent 
from another harness—is permitted under our Terms of Service . However, repurposing the Antigravity harness as a 
raw model proxy for an external agent loop or sharing, pooling, or reselling individual entitlements across multiple 
users is not permitted.
```

## Gemini CLI README (main)

```
> - **Enterprise Code Assist only:** Designed for **Gemini Code Assist Standard / Enterprise** licenses and **Code 
Assist for GitHub** on Google Cloud (your access remains unchanged).
> - **No free tier or Google AI plans:** Free individual access and **Google AI Pro / Ultra** (Google One) moved to 
[Antigravity CLI](https://antigravity.google/product/antigravity-cli) on June 18, 2026 ([transition 
post](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)).
```

## CLI changelog (https://antigravity.google/docs/changelog/?tab=cli)

```
 Fixed repeated sign-in prompts on Linux caused by the OS keyring: the CLI now bypasses the keyring when no D-Bus 
session bus is present (headless hosts and containers), skips it for an hour after a timeout, and uses longer keyring 
timeouts so a slow-but-successful credential read is no longer cut short and forced into a fresh login.
 Fixed running agy over SSH on macOS always bypassing your existing macOS Keychain sign-in and asking you to sign in 
again; when your login Keychain is unlocked, agy now reuses it and falls back to file-based token storage when locked.
 Fixed the macOS "Keychain Not Found" dialog reappearing about once an hour: after a keychain write fails, the CLI 
now saves your sign-in token to its file-based storage for the rest of the session instead of retrying the keychain 
on every token refresh.
 Enabled automatic saving of refreshed OAuth tokens to the OS keyring to reduce authentication prompts.
```
(2901: CLI v1.1.4, the release after v1.1.3 of 2026-07-16; the other lines are later CLI/App entries on the same page.)

## Authenticate, CLI tab (https://antigravity.google/docs/install/)

```
 When launching agy on your local machine, the CLI attempts to access your operating system’s native secure keyring 
(such as Apple Keychain, Linux Secret Service/dbus, or Windows Credential Manager). If a valid token profile is 
found, the CLI authenticates your session silently without opening a browser.
 When running over SSH, the CLI detects the remote connection environment. Because it cannot launch a local web browser, the CLI initiates a manual URL loop:
 Launch agy in your remote terminal session.
 The CLI detects the SSH environment and prints a unique, secure authorization URL.
 Copy this URL and paste it into a web browser on your local machine.
 Sign in with your approved credentials and complete the authentication.
 The browser displays a unique alphanumeric authorization code.
 Copy this code, return to your remote SSH terminal, and paste it into the prompt.
```

## Troubleshooting (https://antigravity.google/docs/cli/troubleshooting/)

```
 Error: failed to retrieve token: secret keyring is locked 
 Antigravity CLI uses secure keychain libraries (Apple Keychain, Linux secret-service through D-Bus, or Windows 
Credential Manager) to encrypt your session tokens. If the background daemon is locked or headless, the CLI can’t 
read credentials.
 Opt out or disable auto-updates : Set the AGY_CLI_DISABLE_AUTO_UPDATE environment variable to true inside your shell profile ( ~/.bashrc or ~/.zshrc ):
 export AGY_CLI_DISABLE_AUTO_UPDATE = true 
```

## Model quotas (https://antigravity.google/docs/cli/commands/usage/)

```
 Model quotas : Your remaining quota for each model group, such as Gemini models (Gemini Flash and Gemini Pro) and 
Claude and GPT models. The models in a group share a weekly limit and a five-hour limit.
 In Antigravity CLI v1.5.22 and later, run agy usage to check your quota without starting an interactive session. It 
prints one row per quota limit, showing the model group, the limit, how much is left (a percentage or a count), and 
when it resets:
 agy usage --json 
 This produces the same output as agy -p "/usage" . The agy usage command isn’t available when you sign in with a 
Gemini API key. Check your key’s usage in Google AI Studio instead.
```

## Plans (https://antigravity.google/docs/plans/)

```
 The highest, most generous quota, refreshed every five hours
 A high, generous quota, refreshed every five hours until the weekly limit is reached
 The baseline rate limits are primarily determined by available capacity and exist to prevent abuse. Under the hood, 
the rate limits correlate with the amount of work done by the agent, which can differ from prompt to prompt. As a 
result, you receive more prompts when your tasks are straightforward and the agent can complete the work quickly, 
while more complex tasks consume more quota.
 Usage limits for this service are subject to modification. These adjustments may be necessary to manage system 
capacity and maintain service stability.
 Never : Never use AI credits automatically; wait until the baseline quota refreshes before using this model further.
 Always : Always use AI credits when the baseline quota is exhausted (automatically switches back to using the 
baseline quota once it refreshes).
```

## Headless mode (https://antigravity.google/docs/cli/headless/)

```
 { "event" : "init" , "conversation_id" : "c3b66b04-872b-4fbe-a3a4-058a026ef20a" , "init" :{ "cwd" : "/home/user/proje
ct" , "tools" :[ "ask_permission" , "run_command" , "write_to_file" , "..." ], "permission_mode" : "request-review" }}
 
 { "event" : "step_update" , "step_update" :{ "conversation_id" : "c3b66b04-872b-4fbe-a3a4-058a026ef20a" , "step_index
" : 0 , "state" : "DONE" , "step_type" : "user_input" }} 
 { "event" : "step_update" , "step_update" :{ "conversation_id" : "c3b66b04-872b-4fbe-a3a4-058a026ef20a" , "step_index
" : 3 , "state" : "DONE" , "step_type" : "agent_response" , "text_delta" : "Git rebase destructively rewrites a branch
's commit history by systematically detaching its unique commits and sequentially reapplying them onto a new base comm
it. \n " , "duration_seconds" : 6.28 , "usage" :{ "input_tokens" : 10302 , "output_tokens" : 582 , "thinking_tokens" :
 551 , "cache_read_tokens" : 8113 , "total_tokens" : 10884 }}} 
 { "event" : "step_update" , "step_update" :{ "conversation_id" : "c3b66b04-872b-4fbe-a3a4-058a026ef20a" , "step_index
" : 4 , "state" : "DONE" , "step_type" : "checkpoint" , "duration_seconds" : 0.53 , "usage" :{ "input_tokens" : 116 , 
"output_tokens" : 7 , "thinking_tokens" : 0 , "cache_read_tokens" : 0 , "total_tokens" : 123 }}} 
 { "event" : "result" , "result" :{ "conversation_id" : "c3b66b04-872b-4fbe-a3a4-058a026ef20a" , "status" : "SUCCESS" 
, "response" : "Git rebase destructively rewrites a branch's commit history by systematically detaching its unique com
mits and sequentially reapplying them onto a new base commit. \n " , "duration_seconds" : 6.88 , "num_turns" : 1 , "us
age" :{ "input_tokens" : 10418 , "output_tokens" : 589 , "thinking_tokens" : 551 , "cache_read_tokens" : 8113 , "total
_tokens" : 11007 }}} 
 { "event" : "step_update" , "step_update" :{ "conversation_id" : "edb1c8c1-50ba-4f3f-87eb-412d0e9d47c3" , "step_index
" : 4 , "state" : "DONE" , "step_type" : "tool" , "tool_name" : "run_command" , "duration_seconds" : 0.07 , "tool_info
" :{ "name" : "run_command" , "parameters" :{ "CommandLine" : "echo hello_headless_demo" }, "output" : "hello_headless
_demo \r\n " }}} 
 { "event" : "user" , "message" : { "content" : "Reply with exactly the word: apple. Nothing else." } } 
```

## Ultra pilot (https://aistudio.google.com/docs/google-ai-plan-in-other-apps)

```
Use your personal Google AI Ultra plan to access Gemini 4 models inside eligible third-party coding tools and agents. 
During this fixed 30-day pilot (through January 9, 2027), Ultra subscribers receive an added monthly allowance with 
zero impact on existing usage limits in the Gemini app, Google AI Studio, or Google Antigravity.
 Only connect your Google AI Ultra plan to the officially listed eligible apps above. Using your subscription in 
unlisted apps, unofficial plugins, or proxies may result in permanent loss of access to this feature.
 Using a remote SSH machine, cloud devbox, or container? Google binds each connection session to the machine where 
you start setup. Copying a saved credential file to another machine does not work. Run the connection command on the 
remote machine and forward the callback port over SSH (`ssh -L :127.0.0.1: user@remote-host`), or open the printed 
link locally and paste the final `http://127.0.0.1:...` callback URL into the remote terminal.
* **Data terms**: Requests made with your Google AI Ultra plan in eligible third-party apps follow the [Gemini API 
Additional Terms of Service for Unpaid Services](/docs/terms#unpaid-services). Prompts, code context, tool calls, and 
responses may be logged and used to improve and develop Google products and models.
* **Added monthly allowance for eligible apps**: During this fixed 30-day pilot (through January 9, 2027), Ultra 
subscribers receive an added monthly allowance to try Gemini 4 models in eligible apps, with zero impact on existing 
usage limits in the Gemini app ([gemini.google.com](https://gemini.google.com)), Google AI Studio, or Google 
Antigravity.
```

## Release manifests (linux_arm64 / linux_amd64)

```
version 1.5.28, url https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-5974023193100288/linux-arm/cli_linux_arm64.tar.gz, sha512 1e38c0ebd06af601…
version 1.5.28, url https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-5974023193100288/linux-x64/cli_linux_x64.tar.gz, sha512 011437903a2f6ecd…
```
