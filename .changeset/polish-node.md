---
'@till-ts/node': patch
---

`load()` and `refresh()` report a store value that does not have its type. A refresh of one key keeps
a `json` key that holds a string. The watch reads the changed keys when the store does not describe
another key, or when another key has a bad value. `applyNotice()` rejects for a store value that does
not have its type, so add a `catch` where you call it. A page keeps its end in a Hono app that gives
the length of the page. `injectPublicResponse` gives back a response with no body.
