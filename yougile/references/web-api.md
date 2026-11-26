# Web-app protocol - what API v2 cannot do

`scripts/yougile-web.mjs` speaks the **internal protocol of the YouGile web app** (reverse-engineered
from ru.yougile.com, web client 41.4.6, protocol `version 4` / `minorVer 11`, November 2026). It is
not an official API. Use it only for what public API v2 cannot do:

| Need | Command |
| --- | --- |
| real @mention (highlighted, notifies the person) | `msg` |
| add/remove a chat participant (who gets notifications) | `subscribe` |
| card order inside a column (read and write) | `order`, `card-order`, `move-card` |
| one-off "sort tasks by sticker" | `sort-column` |
| column order on a board | `col-order` |
| edit a message already sent | `edit-msg` |
| clear a column colour | `col-color <col> none` |
| sticker definitions of non-`string` types (text, numeric): read, show on a board | `get`, `board-sticker` |

Everything else - creating and moving tasks, plain comments, task colour, text/numeric sticker
values - goes through `scripts/yougile.py` (API v2): it validates input, the web protocol does not.

Requirements: Node 22+ (built-in `fetch` and `WebSocket`), no npm packages. Ids are **UUIDs only**:
task codes like `BOT-1526` are not in the web snapshot - resolve one with
`yougile.py tasks get --id BOT-1526` (field `id`).

## Transport and auth

```
 login:    POST https://ru.yougile.com/data/key {email,password}   -> {result:"ok", userId, key}
 snapshot: POST https://yougile.com/data/index-v2 {userId,key,...}  -> companies[].{id, revision, accounts, data:{<id>: obj}}
 writes:   wss://yougile.com:8443/data/ws-native
           <- ["ready"]  -> ["start-request",{userId,key,...}]  <- ["start-response",{result:"ok"}]
           -> ["commit-request",{branch:{companyId,fromRevision,id,changes}}]
           <- ["commit-response",{result:"ok",branchId,allSucceeded:true}]
```

- No cookies, CSRF or headers: `userId` + `key` go in every body and in `start-request`.
- The key is a **web session key** (`<ms>_<64 hex>`), not an API v2 key. A new login does not
  invalidate older keys; no expiry is known (reset by logout everywhere / password change).
- 2FA accounts get `nextStep` instead of a key - the script stops (exit 5). Then the key can be
  taken from a logged-in browser: `localStorage.user_id` / `localStorage.user_key`.
- Each run downloads the full snapshot once (~26 MB, 1.5-3 s) and finds every object there.
- A commit changes objects by path: `plus: [[path, value]]` writes, `minus: [[path, old]]` deletes.
  Lists (`modLists`) are written whole. The server broadcasts the commit, so open browsers update
  at once.

Data layout the commands rely on:

- Projects, boards, columns and tasks are all `Hub` objects; `location` is the parent id.
- The public API lists tasks of a column in its own order, not the one on the board (checked 26.11 on a 70-card column). For display order read `order`.
- Order of cards in a column (and of columns on a board) = `Tag{title:".order", location:<container>}`
  + `Connections{from:<tag>}`, array `modLists[<container>]`.
- Chat participants: one company-wide `Connections` from `Tag{title:"notify"}`, `modLists[<taskId>]`
  = user ids.
- Task chat lives in the task: `task.chat.messages["<ts>"]`; the key `<ts>` is the message `id` in
  API v2 (`GET /chats/{taskId}/messages`).

## Profiles

`~/.yougile/<account>.web.json` = `{userId, key, email}`, mode 600. Profile: `--account <name>`,
else `YOUGILE_WEB_ACCOUNT`, else `YOUGILE_ACCOUNT`, else `default` (`default.web.json`). The same
profile names as `yougile.py`, different files, so one `YOUGILE_ACCOUNT` picks both.

```bash
yw() { node /abs/path/to/yougile/scripts/yougile-web.mjs --account <name> "$@"; }
printf '%s' "$PASSWORD" | yw login user@example.com   # password on stdin only; prints userId
yw whoami                                              # name, userId - check before writing
```

`login` refuses to overwrite a profile that holds another person's key (exit 7; `--force` to
override). Writes appear under the key owner's name, exactly as with API v2. Never print the key.

## Commands

Every write prints one short human-readable result; a failed commit prints `NOT saved: ...` and
exits 2. Ids below are placeholders.

```bash
yw get <objId>                                 # raw object: task, column, board, sticker (Tag), ...

# chat
yw msg <taskId> "Готово, @<userId> посмотри"   # "@<userId>" becomes "@<realName>" + a real mention
yw msg <taskId> "Проверьте" --mention <userId> --mention <userId2>   # appended at the end
yw edit-msg <taskId> <messageKey> "новый текст"
yw subscribe <taskId> <userId>                 # add to chat participants; --off removes

# order
yw order <columnId|boardId>                    # read: cards (columns) in display order, JSON
yw card-order <columnId> <taskId> <taskId>     # these first, in this order; the rest keep order
yw move-card <taskId> --before <taskId>        # or --after <taskId> | --top | --bottom
yw col-order <boardId> <columnId> <columnId>   # these first (leftmost), in this order
yw sort-column <columnId> <stickerId> desc     # one-off sort by sticker value

# looks
yw color <taskId> task-red                     # or none (API v2 can do this too, prefer it)
yw col-color <columnId> 10                     # 1..16, or none - only the web protocol can clear
yw sticker <taskId> <stickerId> "текст"        # any sticker type; --clear removes the value
yw board-sticker <boardId> <stickerId> on      # show (on) / hide (off) a sticker on the board
```

Notes per command:

- **`msg`** writes `text` only: the web app never sends `textHtml`, so there is no `--html` and no
  formatting; for formatting or attachments use `yougile.py tasks comment`. Mentions are `@<userId>`
  (UUID from `yougile.py users list`); the script swaps in `@<realName>` and adds a chunk
  `{type:"user", replacement:"@<realName>", data:{userId}}`, plus the author and every mentioned
  person to chat participants - the same commit the app makes. It prints the `messageKey`.
- **`edit-msg`** rewrites `text` and sets `edited`; the app shows "Edited". Chunks are not rewritten,
  so a mention changed by an edit is not re-highlighted (untested). Editing someone else's message
  is possible and only warns - don't.
- **`card-order` / `move-card` / `col-order`** write the whole list: the given ids first, then the
  rest of the current list, then children missing from it. **Cards created through API v2 are absent
  from the column's order list** until something rewrites it (the app shows them on top, newest
  first); these commands add them. Ids must belong to that column/board, otherwise the script
  refuses. If the container has no order list yet, it is created the way the app creates it.
- **`sort-column`** is a one-off reorder, like "Sort tasks by..." in the column menu: YouGile stores
  no sort setting, new cards ignore it. `string` stickers sort by the order of states in the sticker
  (`asc` = first state on top), `numeric` by number, `text` by string; cards without a value go last.
  The app's own direction for list stickers is inverted - the script's `asc`/`desc` are literal.
- **`sticker`** for a `string` (list) sticker takes a state id and checks it; for `text`/`numeric`
  any string (numbers are stored as strings, `"42"`). API v2 reads and writes these values too
  (`PUT /tasks/{id} {"stickers":{...}}`), so the web command matters only for the board toggle and
  for sticker definitions.
- **`col-color`**: `color: N` in API v2 `/columns` sets the same `hue` N; only clearing needs this.

### Column colour numbers

Stored as `column.data.columnColor = {"hue": N}`; no colour renders as 1. In the column menu 1-8 are
the top (light) row, 9-16 the bottom (saturated) row.

| N | Colour | Light theme | Dark theme | Column background (light) |
| --- | --- | --- | --- | --- |
| 1 | grey-blue (default) | `#7B869E` | `#96A0B6` | `#E3E4EE` |
| 2 | light red | `#FF8C8C` | `#DA7777` | `#ECE0E0` |
| 3 | light orange | `#E9A24F` | `#C2945E` | `#ECE7E0` |
| 4 | light yellow | `#FCE258` | `#FCE258` | `#ECECE0` |
| 5 | light green | `#7CAE5E` | `#6A9750` | `#E0ECE0` |
| 6 | light turquoise | `#49C5BC` | `#54A09B` | `#E0ECEB` |
| 7 | light blue | `#8CACFF` | `#6B86CC` | `#E0E8EC` |
| 8 | light violet | `#CC8CFF` | `#AD71DD` | `#E7E0EC` |
| 9 | dark grey | `#667085` | `#667085` | `#E3E4EE` |
| 10 | red | `#EB3737` | `#DB3C3C` | `#ECE0E0` |
| 11 | orange | `#F2732B` | `#D86727` | `#ECE7E0` |
| 12 | yellow | `#F5CC00` | `#D4B102` | `#ECECE0` |
| 13 | green | `#5CDC11` | `#58B522` | `#E0ECE0` |
| 14 | turquoise | `#08A7A9` | `#08A7A9` | `#E0ECEB` |
| 15 | blue | `#5089F2` | `#467DE1` | `#E0E8EC` |
| 16 | violet | `#E25EF2` | `#BF48CD` | `#E7E0EC` |

A colour set through API v2 shows in an open browser only after reload; web commits show at once.

## Risks - read before writing

- **Unofficial protocol.** Nothing is documented or promised; YouGile can change it any release.
- **Client version constants** (`appVersion 41.4.6`, `version 4`, `minorVer 11`) are copied from
  the web client and may stop working after a YouGile update - expect a refused snapshot or
  `start-response` (exit 4). `YOUGILE_WEB_APP_VERSION` overrides `appVersion`; the current value is
  in the web app's requests (`index-v2` body).
- **No server-side validation.** The server applies almost any change a company member sends. A
  wrong path or value silently corrupts data that the app may then fail to render. Use only the
  commands here; a new kind of change - try it on a test board first, never on a live one.
- **Revision not checked, last write wins.** `fromRevision` is ignored; lists are written whole, so
  an order changed by someone between the snapshot and the commit (a window of seconds) is lost.
- **The key is full access to the account** - everything the person can do in the web app, more
  than an API v2 key. Store it like a password (the profile is mode 600), never print or commit it.
- Untested: creating new sticker definitions, mentions inside edited messages, 2FA login.
