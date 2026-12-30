# Blesus server

Blesus in a browser, self-hosted, for several people. It shows the desktop
app's screens and keeps each user's mail cache, settings and passwords apart.
It lives in the same repository as the desktop app; see the
[main README](../README.md) for how the two differ.

## Install

You need a Linux server with Docker, a domain pointing at it, and ports 80 and
443 open (on Oracle Cloud, add them to the subnet's security list too). The
extra deploy files below are written for Debian with the code in `/opt/blesus`.

```sh
git clone https://github.com/JMTDI/Blesus.git /opt/blesus
cd /opt/blesus
echo "BLESUS_DOMAIN=your-domain.example" > .env
docker compose up -d --build
docker compose logs blesus   # prints the link that creates the first admin
```

The domain is only ever read from `.env`, which Git ignores. Caddy gets the
HTTPS certificate for it by itself.

To stop the containers reaching private networks, including the cloud's
metadata service:

```sh
sudo cp deploy/blesus-firewall.service /etc/systemd/system/
sudo systemctl enable --now blesus-firewall
```

## Update

```sh
cd /opt/blesus
git pull
docker compose up -d --build
```

If the server shouldn't reach out to GitHub, push to it instead. Once, on the
server: `git config receive.denyCurrentBranch updateInstead`. Then from your
computer, and build as above:

```sh
git push user@your-server:/opt/blesus main
```

The system's own updates don't reach inside the containers; to refresh those
weekly:

```sh
sudo cp deploy/blesus-update.service deploy/blesus-update.timer /etc/systemd/system/
sudo systemctl enable --now blesus-update.timer
```

## Harden

These tighten SSH (keys only, no root), stop the machine answering local name
lookups, and let security updates restart it overnight:

```sh
sudo cp deploy/sshd.conf /etc/ssh/sshd_config.d/10-blesus.conf
sudo sshd -t && sudo systemctl reload ssh
sudo install -D -m 644 deploy/resolved.conf /etc/systemd/resolved.conf.d/10-blesus.conf
sudo systemctl restart systemd-resolved
sudo cp deploy/auto-reboot.conf /etc/apt/apt.conf.d/52blesus-reboot
```

To block addresses that keep getting a password wrong, on SSH or on the
website, install [fail2ban](https://github.com/fail2ban/fail2ban):

```sh
sudo apt-get install -y fail2ban
sudo cp deploy/fail2ban/filter.conf /etc/fail2ban/filter.d/blesus.conf
sudo cp deploy/fail2ban/jail.conf /etc/fail2ban/jail.d/blesus.local
sudo install -D -m 644 deploy/fail2ban/after-docker.conf /etc/systemd/system/fail2ban.service.d/blesus.conf
sudo systemctl daemon-reload && sudo systemctl restart fail2ban
sudo fail2ban-client status blesus    # who is blocked
sudo fail2ban-client unban ADDRESS
```

## Accounts

Sign-up is off to begin with. The **Admin** page creates accounts and one-time
invite links, turns sign-up on or off, disables or deletes users, resets
passwords and two-step sign-in, and sets storage limits. Each user can change
their password, turn on two-step sign-in and see their signed-in devices under
their own name at the top right.

Locked out:

```sh
docker compose exec blesus blesus-server reset-password NAME
```

## Back up

Everything is in the `data` volume, including the key that decrypts saved mail
passwords, so keep copies private. With the server stopped:

```sh
docker compose stop blesus
docker compose run --rm --no-deps -T blesus tar -C /data -cz . > blesus-backup.tar.gz
docker compose start blesus
```

### Nightly, to a private repository

`deploy/backup.py` saves everything except downloaded mail, encrypted with
[age](https://age-encryption.org) so only a key you keep elsewhere opens it.
Restoring is described in [deploy/backup-README.md](../deploy/backup-README.md).
On Debian, with the server cloned at `/opt/blesus`:

```sh
sudo apt-get install -y age git
age-keygen -o Blesus-backup.key    # elsewhere: keep this file off the server
sudo install -d -m 700 /var/lib/blesus-backup
sudo nano /var/lib/blesus-backup/recipient.txt    # the public key, "age1..."
sudo ssh-keygen -t ed25519 -N '' -f /var/lib/blesus-backup/ssh_key
sudo cp deploy/github_known_hosts /var/lib/blesus-backup/known_hosts
# Add ssh_key.pub to an empty private repository as a deploy key with write access.
sudo cp deploy/blesus-backup.service deploy/blesus-backup.timer /etc/systemd/system/
echo "BACKUP_REMOTE=git@github.com:you/your-backups.git" | sudo tee /etc/blesus-backup.env
sudo systemctl enable --now blesus-backup.timer
sudo systemctl start blesus-backup    # the first backup, now
```

## All inboxes

With more than one account, Blesus opens on **All inboxes**, a combined list
labelled by account. Open a message to reply, archive or delete it. Turn it off
under Settings → General → Combined inbox. Password-locked inboxes are left out.

## AI search

Search for anything, or type a question, then tap **Ask AI**. If an ordinary
search finds nothing, misspelled words are first fixed from the words in your
mail, and if there's still nothing Ask AI starts by itself. A small model on
the server reads parts of the five emails that match best, including text read
out of their attachments, and answers, so no mail leaves the server. It can be
wrong; the emails it read are listed under the answer. It answers one question at
a time and takes a while on one processor core. It only sees mail that Blesus has
already loaded.

## Email links

Under your name, **Use Blesus for email links** makes `mailto:` links on other
websites open Blesus. Chrome, Edge and Firefox on a computer support this;
phones don't, and iPhones only allow real apps to be the mail app. Links inside
an email work everywhere.

## Notifications

Turn them on per device under Settings → General → Notifications. On an iPhone
or iPad (iOS 16.4 or newer), first add Blesus to the Home Screen and open it from
there. While someone has them on, the server checks their inboxes about every 30
seconds and sends each new email's sender and subject, encrypted for that device,
through the browser maker's push service. A password-locked inbox only says that
something arrived. Signing out stops them. The signing key is `push.key` in the
data directory; devices have to turn notifications on again if it's lost.

## Phones

On a phone the app shows one screen at a time, the back button or swipe closes
the one on top, and a round button on the mail list starts a new email. Use the
browser's **Add to Home Screen** to open it full screen like an app.

## Background sync

The server keeps every account's stored mail up to date, also when nobody has
Blesus open: new mail and changes first (inbox before other folders), then
bodies of recent mail (the newest 1000 per folder, up to 2 MB each, not Trash,
Spam or locked folders), then headers of older mail. It works on one account at
a time, pauses while the AI is answering, and stops bulk downloading once a user
has used 60% of their storage. Attachments' text isn't read by the server.

## Limits

- Rules run only while a tab is open. Scheduled messages are sent by the
  server whether or not one is.
- Outlook and Hotmail accounts can't sign in (Blesus has no OAuth).
- Whoever runs the server can read its users' mail and passwords.

## Settings

| Variable | Meaning | Default |
| --- | --- | --- |
| `BLESUS_PUBLIC_URL` | Address people use; `https` makes cookies secure | `http://localhost:8080` |
| `BLESUS_LISTEN` | Address and port to listen on | `127.0.0.1:8080` |
| `BLESUS_DATA` | Where everything is stored | `data` |
| `BLESUS_WEB` | The built web files | `dist-web` |
| `BLESUS_BEHIND_PROXY` | `1` to take visitors' addresses from the proxy | off |
| `BLESUS_ALLOW_PRIVATE_HOSTS` | `1` to allow mail servers on private networks | off |
| `BLESUS_AI_URL` | A llama.cpp or other OpenAI-style server for **Ask AI** | off |
| `BLESUS_SYNC` | `0` to turn background sync off | on |

## Develop

From the repository root:

```sh
npm ci
npx vite build -c vite.web.config.ts
cargo run --manifest-path server/Cargo.toml
```
