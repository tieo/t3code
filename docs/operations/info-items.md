# Info items

Cards that agents put in front of the user with `tell_user` (`t3 info-items tell`). A card leaves every client when it is replaced, withdrawn or answered, when the open item it answers closes, when the thread that asked a decision is archived or deleted, and when a status passes its eta by a day. A decision nobody answered for 7 days stays and carries `old: true`.

## Clean up cards that are stale today

Run against the server you want cleaned, from a shell that reaches it:

```sh
t3 info-items list --state open          # what clients show now
t3 info-items list --state all --json    # the last month, withdrawn cards marked
t3 info-items withdraw <itemId>          # one card, for every client
```

To withdraw every card that is old:

```sh
t3 info-items list --json | jq -r '.[] | select(.old) | .itemId' | xargs -n1 t3 info-items withdraw
```

A withdrawn card stays in `--state all` with who withdrew it and when. The CLI is a full-access client, so it may withdraw any card; an agent calling `tell_user` may withdraw only the cards its own thread made.
