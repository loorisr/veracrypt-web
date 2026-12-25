#!/usr/bin/env bash
# Régénère test/fixtures avec le vrai VeraCrypt et les outils Linux habituels.
# À lancer en root sur Linux, avec : veracrypt ≥ 1.26.29 (console), dosfstools, mtools,
# exfatprogs, exfat-fuse. Les fixtures sont versionnées : ce script ne sert qu'à les refaire.
set -euo pipefail
export TZ=UTC LC_ALL=C.UTF-8 MTOOLS_SKIP_CHECK=1

out="$(cd "$(dirname "$0")/.." && pwd)/test/fixtures"
work="$(mktemp -d)"
mnt="$work/mnt"
mkdir -p "$out" "$mnt"
trap 'mountpoint -q "$mnt" && fusermount -u "$mnt"; veracrypt --text --non-interactive -u >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

node "$(dirname "$0")/make-fixture-tree.ts" "$work/full" "$work/small" "$out"

# --- Remplissage ---------------------------------------------------------------------------

# FAT : des fichiers bouche-trous supprimés un sur deux obligent « gros.bin » à se fragmenter.
fill_fat() { # image, arborescence
  head -c 3000 /dev/zero >"$work/filler"
  for i in $(seq 10 29); do mcopy -i "$1" "$work/filler" "::T$i"; done
  for i in $(seq 10 2 28); do mdel -i "$1" "::T$i"; done
  mcopy -i "$1" -s -m "$2"/* ::/
  for i in $(seq 11 2 29); do mdel -i "$1" "::T$i"; done
}

# exFAT : deux fichiers écrits en alternance sont entrelacés sur le disque.
fill_exfat() { # périphérique bloc, arborescence
  mount.exfat-fuse "$1" "$mnt" >/dev/null 2>&1
  local size offset=0 chunk=20000
  size=$(stat -c %s "$2/gros.bin")
  while ((offset < size)); do
    tail -c +$((offset + 1)) "$2/gros.bin" | head -c $chunk >>"$mnt/gros.bin" || true
    head -c 5000 /dev/zero >>"$mnt/entrelacé.tmp"
    offset=$((offset + chunk))
  done
  cp -r "$2"/* "$mnt"/ 2>/dev/null
  rm "$mnt/entrelacé.tmp"
  find "$mnt" -exec touch -d '2026-03-14 15:09:26' {} +
  sync
  fusermount -u "$mnt"
}

# --- Images brutes (compressées) -------------------------------------------------------------

raw() { # nom, taille, commande de formatage…
  local name=$1 size=$2 image="$work/$1.img"
  shift 2
  truncate -s "$size" "$image"
  "$@" "$image" >/dev/null
  if [[ $name == exfat ]]; then
    local loop
    loop=$(losetup --find --show "$image")
    fill_exfat "$loop" "$work/full"
    losetup -d "$loop"
  else
    fill_fat "$image" "$work/full"
  fi
  gzip -9 -n -c "$image" >"$out/$name.img.gz"
}
raw fat12 4M mkfs.fat -F 12 -s 4 -n 'DOUZE' -i 12121212
raw fat16 16M mkfs.fat -F 16 -s 4 -n 'SEIZE' -i 16161616
raw fat32 40M mkfs.fat -F 32 -s 1 -n 'TRENTE-DEUX' -i 32323232
raw exfat 8M mkfs.exfat -c 4K -L 'Été exFAT'

# --- Conteneurs VeraCrypt --------------------------------------------------------------------

vc=(veracrypt --text --non-interactive)
create() { # fichier, taille, options…
  local file=$1 size=$2
  shift 2
  rm -f "$file"
  "${vc[@]}" --create "$file" --size="$size" --encryption=AES --filesystem=none \
    --volume-type=normal --random-source=/dev/urandom "$@" >/dev/null
}
with_volume() { # fichier, commande recevant le périphérique, options…
  local file=$1 action=$2 device
  shift 2
  "${vc[@]}" --mount "$file" --filesystem=none --protect-hidden=no -m=nokernelcrypto --slot=9 "$@" >/dev/null
  device=$("${vc[@]}" --list | awk '{ print $(NF-1) }')
  "$action" "$device"
  sync
  "${vc[@]}" -u "$file" >/dev/null
}
as_fat() { # mtools préfère un fichier : on vise celui que VeraCrypt expose derrière le périphérique
  local volume
  volume=$(losetup --noheadings --output BACK-FILE "$1")
  mkfs.fat -n 'COFFRE' "$volume" >/dev/null
  fill_fat "$volume" "$work/small"
}
as_exfat() { mkfs.exfat -b 64K -c 4K -L 'Coffre' "$1" >/dev/null && fill_exfat "$1" "$work/small"; }

create "$out/sha512-fat.hc" 1M --hash=SHA-512 --password='motdepasse' --pim=0 -k ''
with_volume "$out/sha512-fat.hc" as_fat --password='motdepasse' --pim=0 -k ''

create "$out/argon2id-exfat.hc" 2M --hash=Argon2id --password='pässwörd €' --pim=0 -k ''
with_volume "$out/argon2id-exfat.hc" as_exfat --password='pässwörd €' --pim=0 -k ''

keys="$out/cle-1.key,$out/cle-2.key"
create "$out/sha256-keyfiles.hc" 1M --hash=SHA-256 --password='avec fichiers-clés' --pim=490 -k "$keys"
with_volume "$out/sha256-keyfiles.hc" as_fat --password='avec fichiers-clés' --pim=490 -k "$keys"

# Volume caché : extérieur en SHA-512, caché en Argon2id avec un petit PIM (phrase longue exigée).
hidden='phrase secrète du volume caché'
create "$out/hidden.hc" 2M --hash=SHA-512 --password='volume extérieur' --pim=0 -k ''
with_volume "$out/hidden.hc" as_fat --password='volume extérieur' --pim=0 -k ''
"${vc[@]}" --create "$out/hidden.hc" --size=1M --encryption=AES --filesystem=none --volume-type=hidden \
  --random-source=/dev/urandom --hash=Argon2id --password="$hidden" --pim=1 -k '' >/dev/null
with_volume "$out/hidden.hc" as_fat --password="$hidden" --pim=1 -k ''

chmod 644 "$out"/*
ls -la "$out"
