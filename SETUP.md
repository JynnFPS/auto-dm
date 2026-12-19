# Setup

You need an Instagram account, a Facebook account and a Railway account. There's no code to write.

## 1. Make your server

Railway runs it for you, day and night. Its trial is free for 30 days; after that, always-on is $5 a month.

[Open the one-click page](https://railway.com/new/template/myKILP), press **Configure**, type a password you choose next to `DASHBOARD_PASSWORD`, save it, then press **Deploy**. It sets up everything else by itself.

If you set it up without that page, the server needs three things on Railway:

- a variable called `DASHBOARD_PASSWORD`: the password you'll sign in with
- a volume (storage) at `/data`, so nothing is lost when it updates
- a public address: the service's Settings, then Networking, then Generate Domain

## 2. Open it

Go to your server's address, or press **Connect my server** in UGC Ledger's DMs tab. Sign in with your password.

It shows five steps, and checks each one before moving on:

1. Make your Meta app
2. Connect your Instagram
3. Let Meta tell you about comments (usually done for you)
4. Add your link
5. Try it, with a real comment from another account

The Meta app can stay unpublished for your own accounts. Add each one as an Instagram Tester.

## If something stops

- **No replies:** open the dashboard's Activity page. It says why a message didn't go out.
- **Signed out:** make a new token in Meta (step 2) and add the account again in the dashboard. Its settings stay.
- **Forgot the password:** it's `DASHBOARD_PASSWORD` under Variables on Railway. Changing it there signs everyone out.

## Good to know

- Instagram allows one DM per comment, within 7 days of it.
- Follow-ups only reach people within 24 hours of their last message to you.

## Setting it up by hand

For running it yourself with a `.env` file: copy `.env.example` to `.env`, fill it in, then run `npm install` and `npm start`. When `META_APP_SECRET` is set there (or in Railway's variables), the setup page turns itself off and those values are used.
