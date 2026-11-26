---
name: yougile
description: Work with YouGile (yougile.com / ru.yougile.com) task boards through its REST API v2 - list and search tasks, create and edit tasks, move them between columns, comment on them, and manage projects, boards, columns and users. Includes a guided first-run flow that walks the user through issuing an API key and stores it for later. Use this skill whenever the user mentions YouGile, Юджайл, a YouGile board/project/task, a task code like "SAI-515", or asks to create/update/close tasks in their YouGile workspace - even if they do not say "API".
---

# YouGile REST API v2

A dependency-free helper (`scripts/yougile.py`, Python 3.8+, stdlib only) plus the knowledge needed
to drive the YouGile API directly. Everything the script prints is JSON, so its output can be read,
filtered and chained without extra parsing rules.

## Step 0 - always check auth first

```bash
python3 scripts/yougile.py status
```

- `"hasKey": true, "ok": true` → the token works, go straight to the task.
- `"hasKey": false`, or `"ok": false` with 401/403 → read `references/auth.md` and run the flow
  there. Never guess a key and never keep retrying a rejected one.

Short version (details in `references/auth.md`):

- **Default, any OS** - `login --web [--account <name>]`: a one-time page on 127.0.0.1 opens in
  the user's browser, they type email and password (and pick a company), the script gets and saves
  the key itself. **Run it as a background Bash command and end the turn** - it exits by itself
  when the user is done (or after 10 minutes, exit 8) and that wakes you. If it reports
  `"browserOpened": false`, give the user the printed `url` and `hint` (ssh port forward). No
  terminal, nothing to copy. Admin rights are **not** required. Fallback on a Mac: `login --dialog`.
- **The user pasted login and password into the chat** - that is their call: use them right away
  (`login --password-stdin`, password via heredoc, never as an argument), do not repeat the
  password, add one line suggesting a password change. No refusals, no lectures.
- **A ready key** - `setup --key`.

## Several accounts - check whose key before writing

Keys live in profiles: `~/.yougile/credentials.json` is `default`, any other
`~/.yougile/<name>.json` is the profile `<name>`. Pick one with `--account <name>` (before or after
the subcommand) or `YOUGILE_ACCOUNT=<name>`.

```bash
python3 scripts/yougile.py accounts --check          # profiles and whose key each is
python3 scripts/yougile.py --account lesha whoami    # name and id of the key owner
```

Everything the API writes appears **under the key owner's name** - a comment sent with a bot's key
is the bot's comment (and a bot may skip it as its own). Before a comment, a card or any edit made
on a person's behalf, run `whoami` for the profile you are about to use; `tasks comment` also
prints `Posted as <name>` to stderr. `login`/`setup` refuse to overwrite a working key of another
person in a profile - save it under its own `--account`. Never print a key: `status` shows a
preview, `whoami`/`accounts` show only owners.

## Calling the script

`scripts/yougile.py` below is relative to this skill's directory. Call it by its absolute path
rather than `cd` into the skill: the agent's shell may reset the working directory between calls.
For several calls in one command, wrap it in a **function**, not a string variable:

```bash
yg() { python3 /abs/path/to/yougile/scripts/yougile.py --account <name> "$@"; }
yg whoami; yg tasks get --id SAI-515
```

`Y="python3 .../yougile.py"; $Y whoami` breaks: zsh (the default shell on macOS and on many
Linux setups) does not split an unquoted variable into words, so it looks for a program literally
named `python3 .../yougile.py` ("no such file or directory"). A function works the same in zsh
and bash. To fix the profile for a whole session, `export YOUGILE_ACCOUNT=<name>` also works.

## Core commands

All commands accept `--account`, `--key` and `--base-url`; self-hosted installs need
`--base-url https://<domain>/api-v2` (save it once via `setup --base-url ...`).

```bash
# structure: projects -> boards -> columns -> tasks
python3 scripts/yougile.py projects list --all
python3 scripts/yougile.py boards list --project-id <projectId> --all
python3 scripts/yougile.py columns list --board-id <boardId> --all

# tasks
python3 scripts/yougile.py tasks list --column-id <columnId> --all
python3 scripts/yougile.py tasks list --title "деплой"          # substring search, case-insensitive
python3 scripts/yougile.py tasks get --id <taskId|SAI-515>
python3 scripts/yougile.py tasks create --title "Починить логин" --column-id <columnId> \
    --description "Падает на проде" --assigned <userId> --deadline-ms 1767225600000
python3 scripts/yougile.py tasks update --id <taskId> --title "Новое название" --description "..."
python3 scripts/yougile.py tasks move --id <taskId> --column-id <otherColumnId>
python3 scripts/yougile.py tasks complete --id <taskId>
python3 scripts/yougile.py tasks comments --id <taskId>
python3 scripts/yougile.py tasks comment --id <taskId> --text "Готово, проверьте"   # plain, shown verbatim
python3 scripts/yougile.py tasks comment --id <taskId> --text "Готово" --html "<b>Готово</b>"  # formatted
python3 scripts/yougile.py tasks comment --id <taskId> --text "Было/стало" --image before.png --image after.png  # attachments

# people
python3 scripts/yougile.py users list --all
```

Anything the wrappers do not cover goes through the raw escape hatch, which reuses the same auth,
retries and error messages:

```bash
python3 scripts/yougile.py request GET /group-chats --query limit=10
python3 scripts/yougile.py request PUT /tasks/<id> --data '{"archived":true}'
```

Create/update bodies also accept `--json '{...}'` for fields the flags do not expose
(`checklists`, `stickers`, `timeTracking`, `subtasks`, `color`, ...). Flags win over `--json`.

## Rules that save round trips

- **IDs, not names.** Tasks live in columns; to create one you need a `columnId`. Resolve it by
  walking projects → boards → columns and reuse it for the rest of the conversation.
- **`projectId` is not a task filter.** The API rejects it. Filter by `columnId`, `assignedTo` or
  `title`; to cover a project, collect its columns and iterate.
- **`PUT` replaces arrays but merges `stickers`.** Sending one checklist or one subtask deletes the
  others - read, append, send the whole list. See `references/recipes.md`.
- **Lists paginate** as `{"content": [...], "paging": {...}}`. Pass `--all` for everything,
  `--limit` for a sample. YouGile's `offset` paging drops and duplicates rows, so `--all` asks for
  one 1000-row page instead of walking offsets; do not force a small `--limit` alongside it.
- **Search returns archived tasks and subtasks.** `archived: true` does not hide anything, and
  subtasks have no `columnId` - check both before reporting results.
- **400 and 404 are often permission errors**, not bad requests or missing objects. Do not retry;
  see the table in `references/auth.md`.
- **Rate limit ≈ 50 requests/minute per company.** The script retries 429 with backoff; batch work
  sequentially rather than in parallel fan-out.
- **Nothing is truly deleted** - `--deleted true` is the delete, `--archived true` archives. Prefer
  archiving unless the user asked for deletion, and confirm destructive or mass changes first.
- **Write actions echo `{"id": ...}` only.** Report what changed in words, not raw JSON.
- **API v2 cannot @-mention anyone.** `@Name` in a comment stays plain text - no highlight, no
  notification. For a real mention use the web script: `yougile-web.mjs msg <taskId> "... @<userId>"`
  (see below and `references/web-api.md`).

## Web protocol (for what API v2 cannot do)

`scripts/yougile-web.mjs` (Node 22+, no deps) drives the **unofficial** internal protocol of the
YouGile web app: real @mentions, chat participants, card order in a column, one-off sort by
sticker, column order, editing a sent message, clearing a column colour. Everything else stays on
`yougile.py`. It has its own key per profile (`~/.yougile/<account>.web.json`, `login <email>` with
the password on stdin), takes UUIDs only (no `BOT-1526` codes) and has **no server-side
validation** - read `references/web-api.md` before the first write.

```bash
yw() { node /abs/path/to/yougile/scripts/yougile-web.mjs --account <name> "$@"; }
yw whoami                                         # whose key - check before writing
yw msg <taskId> "Посмотри, @<userId>"             # real mention + adds them to chat participants
yw order <columnId|boardId>                    # read: cards (columns) in display order, JSON
yw card-order <columnId> <taskId> <taskId>        # these cards first, the rest keep order
yw move-card <taskId> --top                       # or --before/--after <taskId>, --bottom
yw edit-msg <taskId> <messageKey> "новый текст"
yw col-color <columnId> none
```

## Where to look next

| File | Read it when |
| --- | --- |
| `references/auth.md` | no key, key rejected, or a call fails on permissions |
| `references/recipes.md` | acting on a task: search, comment, stickers, deadlines, subtasks, board layout |
| `references/api.md` | you need an endpoint, a field shape or an error code the wrappers do not cover |
| `references/web-api.md` | API v2 cannot do it: mentions, chat participants, card/column order, editing a message, clearing a column colour |

If an endpoint's exact shape is uncertain, the live interactive documentation at
https://ru.yougile.com/api-v2 is authoritative - check there rather than guessing field names.

## Portability

The skill only assumes `python3` and network access to the YouGile host; no pip installs, no
Claude-specific tools. Any agent that can run a shell command can use it. Only the
optional web-protocol script (`yougile-web.mjs`) needs Node 22+. Without a shell, an agent
can still work from `references/api.md` and issue plain HTTP requests with
`Authorization: Bearer <key>`.
