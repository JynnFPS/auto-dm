# Auto DM

Someone comments on your Instagram post, and this sends them your link in a DM. It's your own copy, on your own server, for your own accounts.

## Set it up

You need an Instagram account, a Facebook account and a Railway account. There's no code to write.

1. [Make your server on Railway](https://railway.com/new/template/myKILP). Press **Configure**, type a password you choose next to `DASHBOARD_PASSWORD`, save it, then press **Deploy**.
2. Open your server's address and sign in with that password.
3. Follow the five steps it shows. Each one is checked before you move on.

`SETUP.md` has more, including what to do if something stops.

## What happens when someone comments

1. Instagram tells the server about the comment. The server checks it really came from Meta.
2. It looks for one of your keywords. No match means no DM, unless "Everyone else" is on.
3. If that person already got a DM in the last 24 hours, it stops there.
4. With **follow first** on, the DM asks them to follow you, and the link goes out once they do. With it off, the link goes out straight away.
5. It can also post a short public reply, like "Check your DMs", and send one reminder to people who didn't tap.

It uses Instagram's official API. Nobody's password is ever asked for.

## Privacy

Your Meta app's secret, your Instagram sign-in and your messages stay in your server's own database. Anyone with your dashboard password can see them, so pick a good one.

## Running it yourself

```bash
npm install
npm start
```

needs Node 22 or newer and a public https address. `npm test` runs the checks against a pretend Instagram, so nobody gets messaged.
