#!/usr/bin/env python3
"""Saves what can't be downloaded again, encrypted, to a Git repository.

Downloaded mail is left out: the mail servers still have it, and a restored
server fetches it again. The server only holds the public half of the key.

BACKUP_HOME (default /var/lib/blesus-backup) holds recipient.txt, the SSH key
"ssh_key" and "known_hosts". BACKUP_REMOTE names the repository; without it
the backup is only kept here. BLESUS_DATA is the data folder, by default the
Docker volume's.
"""

import datetime
import glob
import json
import os
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile

KEEP = 14
# GitHub refuses anything over 100 MB.
LARGEST = 95 * 1024 * 1024
HERE = os.path.dirname(os.path.abspath(__file__))


def run(*command, **options):
    return subprocess.run(command, check=True, **options)


def output(*command):
    return run(*command, stdout=subprocess.PIPE, text=True).stdout.strip()


def snapshot(source, target):
    """A consistent copy of a database that's in use."""
    os.makedirs(os.path.dirname(target), exist_ok=True)
    original = sqlite3.connect(source, timeout=60)
    copy = sqlite3.connect(target)
    original.backup(copy)
    original.close()
    return copy


def forget_downloads(db):
    """Removes downloaded mail, and the notes of how far downloading had got."""
    db.execute("DELETE FROM messages WHERE imap_uid > 0")
    for table in ("search_index", "attachment_cache", "attachment_text_cache", "attachment_ocr_cache"):
        db.execute(f"DELETE FROM {table}")
    db.execute("DELETE FROM settings WHERE key GLOB 'server_sync_*' OR key GLOB 'sync_state_*'")
    for index in ("messages_fts", "search_fts"):
        if db.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (index,)).fetchone():
            db.execute(f"INSERT INTO {index}({index}) VALUES ('rebuild')")
    db.commit()
    db.execute("VACUUM")


def referring(db):
    """The text naming the uploaded files still wanted: those of drafts and of
    email waiting to be sent. None if it can't be told."""
    try:
        rows = db.execute(
            "SELECT attachments_json FROM drafts"
            " UNION ALL SELECT job_json FROM scheduled_sends WHERE sent_at IS NULL"
            " UNION ALL SELECT payload_json FROM scheduled_sends WHERE sent_at IS NULL"
        )
        return "".join(text for (text,) in rows if text)
    except sqlite3.OperationalError:
        # A database from an older version.
        return None


def copy_uploads(source, target, wanted):
    for folder, _, names in os.walk(source):
        for name in names:
            # As it is written inside JSON.
            if wanted is None or json.dumps(name, ensure_ascii=False)[1:-1] in wanted:
                kept = os.path.join(target, os.path.relpath(folder, source))
                os.makedirs(kept, exist_ok=True)
                shutil.copy2(os.path.join(folder, name), os.path.join(kept, name))


def collect(data, staging):
    snapshot(f"{data}/server.db", f"{staging}/server.db").close()
    for name in ("secret.key", "push.key"):
        if os.path.exists(f"{data}/{name}"):
            shutil.copy2(f"{data}/{name}", f"{staging}/{name}")
    for user in glob.glob(f"{data}/users/*"):
        kept = f"{staging}/users/{os.path.basename(user)}"
        os.makedirs(kept, exist_ok=True)
        wanted = None
        if os.path.exists(f"{user}/blesus.db"):
            db = snapshot(f"{user}/blesus.db", f"{kept}/blesus.db")
            forget_downloads(db)
            wanted = referring(db)
            db.close()
        if os.path.exists(f"{user}/secrets.bin"):
            shutil.copy2(f"{user}/secrets.bin", f"{kept}/secrets.bin")
        copy_uploads(f"{user}/uploads", f"{kept}/uploads", wanted)


def store(encrypted, repo, name):
    """Puts the backup in the repository, in numbered parts if GitHub wouldn't
    take it whole."""
    for earlier in glob.glob(f"{repo}/{name}*"):
        os.remove(earlier)
    if os.path.getsize(encrypted) <= LARGEST:
        os.replace(encrypted, f"{repo}/{name}")
    else:
        run("split", f"--bytes={LARGEST}", "--numeric-suffixes", "--suffix-length=3", encrypted, f"{repo}/{name}.")


def rotate(repo):
    """Keeps the newest days' backups, each with all of its parts."""
    files = glob.glob(f"{repo}/blesus-*.tar.gz.age*")
    days = sorted({os.path.basename(file).split(".")[0] for file in files})
    for file in files:
        if os.path.basename(file).split(".")[0] in days[:-KEEP]:
            os.remove(file)


def publish(repo, remote, home):
    """One commit holding the latest backups, so old ones really do go."""
    git = ("git", "-C", repo, "-c", "user.name=Blesus backup", "-c", "user.email=backup@blesus.invalid")
    run(*git, "add", "--all")
    commit = output(*git, "commit-tree", output(*git, "write-tree"), "-m", "Backups")
    run(*git, "update-ref", "refs/heads/main", commit)
    ssh = f"ssh -i {home}/ssh_key -o IdentitiesOnly=yes -o UserKnownHostsFile={home}/known_hosts -o StrictHostKeyChecking=yes"
    run(*git, "push", "--quiet", "--force", remote, "main", env={**os.environ, "GIT_SSH_COMMAND": ssh})
    # Remembers what the other side has, so the next push sends only what's new.
    run(*git, "update-ref", "refs/remotes/origin/main", commit)
    run(*git, "reflog", "expire", "--expire=now", "--all")
    run(*git, "gc", "--quiet", "--prune=now")


def main():
    os.umask(0o077)
    home = os.environ.get("BACKUP_HOME", "/var/lib/blesus-backup")
    remote = os.environ.get("BACKUP_REMOTE")
    data = os.environ.get("BLESUS_DATA") or output(
        "docker", "volume", "inspect", "blesus_data", "--format", "{{.Mountpoint}}"
    )
    repo = f"{home}/repo"
    if not os.path.isdir(f"{repo}/.git"):
        run("git", "init", "--quiet", "--initial-branch=main", repo)

    name = f"blesus-{datetime.datetime.now(datetime.timezone.utc):%Y-%m-%d}.tar.gz.age"
    with tempfile.TemporaryDirectory(dir=home) as work:
        staging = f"{work}/data"
        os.makedirs(staging)
        collect(data, staging)
        with tarfile.open(f"{work}/data.tar.gz", "w:gz") as tar:
            tar.add(staging, arcname=".")
            settings = os.path.join(HERE, "..", ".env")
            if os.path.exists(settings):
                tar.add(settings, arcname="./env")
        run("age", "-R", f"{home}/recipient.txt", "-o", f"{work}/{name}", f"{work}/data.tar.gz")
        size = os.path.getsize(f"{work}/{name}")
        store(f"{work}/{name}", repo, name)

    rotate(repo)
    shutil.copyfile(os.path.join(HERE, "backup-README.md"), f"{repo}/README.md")
    if remote:
        publish(repo, remote, home)
    print(f"saved {name}, {size / 1048576:.1f} MB")


if __name__ == "__main__":
    main()
