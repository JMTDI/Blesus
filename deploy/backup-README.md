# Blesus backups

A new encrypted backup of the server each night; the last 14 are kept. Each
holds accounts, two-step sign-in, saved mail passwords, settings, contacts,
drafts and attachments waiting to be sent. Downloaded mail isn't included: the
mail servers have it, and a restored server fetches it again.

A large backup is split into parts, ending `.age.000`, `.age.001` and so on.

Only the key file `Blesus-backup.key` can open them. **It isn't stored here or
on the server. Without it these files are useless.**

## Restore

Set up a server as in the project's `server/README.md` and start it once, then
copy the newest backup (all of its parts, if it has them) and the key to it and
run, in the project folder:

```sh
sudo apt-get install -y age
docker compose stop blesus
data=$(sudo docker volume inspect blesus_data --format '{{.Mountpoint}}')
sudo find "$data" -mindepth 1 -delete
cat blesus-DATE.tar.gz.age* | age -d -i Blesus-backup.key | sudo tar -xzf - -C "$data"
sudo mv "$data/env" .env
sudo chown -R 10001:10001 "$data"
rm Blesus-backup.key
docker compose up -d
```

Scheduled emails that were due after the backup was made are sent again if the
old server had already sent them.
