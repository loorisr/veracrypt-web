#!/usr/bin/env bash
# Régénère test/fixtures avec le vrai VeraCrypt et les outils Linux habituels.
# À lancer en root sur Linux, avec : veracrypt ≥ 1.26.29 (console), dosfstools, mtools,
# exfatprogs, exfat-fuse, ntfs-3g, attr. Les fixtures sont versionnées : ce script ne sert qu'à les refaire,
# toutes ou seulement celles dont le nom est donné : scripts/make-fixtures.sh fat16 hidden
set -euo pipefail
export TZ=UTC LC_ALL=C.UTF-8 MTOOLS_SKIP_CHECK=1

out="$(cd "$(dirname "$0")/.." && pwd)/test/fixtures"
work="$(mktemp -d)"
mnt="$work/mnt"
mkdir -p "$out" "$mnt"
trap 'mountpoint -q "$mnt" && fusermount -u "$mnt"; veracrypt --text --non-interactive -u >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

names=" $* "
wanted() { [[ $names == '  ' || $names == *" $1 "* ]]; }

node "$(dirname "$0")/make-fixture-tree.ts" "$work" "$out"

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

# NTFS : même principe, avec en plus ce que seul ce format permet.
fill_ntfs() { # image ou périphérique, arborescence
  ntfs-3g -o compression "$1" "$mnt"
  mkdir "$mnt/compressé"
  setfattr -n system.ntfs_attrib_be -v 0x00000810 "$mnt/compressé" # hérité par les fichiers créés dedans
  cp -r --sparse=always "$2"/* "$mnt"/
  [[ -n $(ls -A "$mnt/compressé") ]] || rmdir "$mnt/compressé"
  rm "$mnt/gros.bin"
  local size offset=0 chunk=2048
  size=$(stat -c %s "$2/gros.bin")
  while ((offset < size)); do
    tail -c +$((offset + 1)) "$2/gros.bin" | head -c $chunk >>"$mnt/gros.bin" || true
    head -c $chunk /dev/zero >>"$mnt/entrelacé.tmp"
    offset=$((offset + chunk))
  done
  rm "$mnt/entrelacé.tmp"
  # Nom court « DOS » en plus du nom long, et second nom pour un même fichier.
  setfattr -n system.ntfs_dos_name -v 'LISEZ-~1.TXT' "$mnt/Lisez-moi.txt"
  # Ce que la page montre sans pouvoir l'ouvrir : lien symbolique, jonction, fichier CompactOS.
  : >"$mnt/lien.txt"
  reparse "$mnt/lien.txt" 0c0000a0 'documents\notice.pdf' 01000000
  mkdir "$mnt/jonction"
  reparse "$mnt/jonction" 030000a0 'C:\Données' ''
  head -c 5000 /dev/zero >"$mnt/compact.exe"
  setfattr -n system.ntfs_reparse_data -v 0x170000801000000001000000020000000100000000000000 "$mnt/compact.exe"
  find "$mnt" -exec touch -h -d '2026-03-14 15:09:26' {} + 2>/dev/null || true
  sync
  fusermount -u "$mnt"
}
reparse() { # fichier, étiquette, cible, champ propre aux liens symboliques
  local name length
  name=$(printf %s "$3" | iconv -t UTF-16LE | od -An -v -tx1 | tr -d ' \n')
  length=$(le16 $((${#name} / 2)))
  setfattr -n system.ntfs_reparse_data -v "0x$2$(le16 $((8 + ${#4} / 2 + ${#name})))00000000$length$length$length$4$name$name" "$1"
}
le16() { printf '%02x%02x' $(($1 & 255)) $(($1 >> 8)); }

# --- Images brutes (compressées) -------------------------------------------------------------

raw() { # nom, taille, commande de formatage…
  wanted "$1" || return 0
  local name=$1 size=$2 image="$work/$1.img"
  shift 2
  truncate -s "$size" "$image"
  "$@" "$image" >/dev/null 2>&1
  if [[ $name == exfat ]]; then
    local loop
    loop=$(losetup --find --show "$image")
    fill_exfat "$loop" "$work/full"
    losetup -d "$loop"
  elif [[ $name == ntfs ]]; then
    fill_ntfs "$image" "$work/ntfs"
  else
    fill_fat "$image" "$work/full"
  fi
  gzip -9 -n -c "$image" >"$out/$name.img.gz"
}
raw fat12 4M mkfs.fat -F 12 -s 4 -n 'DOUZE' -i 12121212
raw fat16 16M mkfs.fat -F 16 -s 4 -n 'SEIZE' -i 16161616
raw fat32 40M mkfs.fat -F 32 -s 1 -n 'TRENTE-DEUX' -i 32323232
raw exfat 8M mkfs.exfat -c 4K -L 'Été exFAT'
raw ntfs 10M mkntfs -F -c 1024 -L 'Été NTFS'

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
  fill_fat "$volume" "$work/${tree:-small}"
}
as_exfat() { mkfs.exfat -b 64K -c 4K -L 'Coffre' "$1" >/dev/null && fill_exfat "$1" "$work/small"; }
as_ntfs() { mkntfs -F -c 4096 -L 'Coffre' "$1" >/dev/null 2>&1 && fill_ntfs "$1" "$work/small"; }
container() { # nom, taille, remplissage (ou « vide »), options communes à la création et au montage…
  wanted "$1" || return 0
  local file="$out/$1.hc" size=$2 action=$3
  shift 3
  create "$file" "$size" "$@"
  [[ $action == vide ]] || with_volume "$file" "$action" "$@"
}

keys="$out/cle-1.key,$out/cle-2.key"
container sha512-fat 1M as_fat --hash=SHA-512 --password='motdepasse' --pim=0 -k ''
container argon2id-exfat 2M as_exfat --hash=Argon2id --password='pässwörd €' --pim=0 -k ''
container sha512-ntfs 3M as_ntfs --hash=SHA-512 --password='motdepasse' --pim=0 -k ''
container sha256-keyfiles 1M as_fat --hash=SHA-256 --password='avec fichiers-clés' --pim=490 -k "$keys"
# Sans mot de passe ; contient des fichiers à ouvrir dans un onglet, dont des documents piégés.
tree=web container keyfile-only 512K as_fat --hash=SHA-512 --password='' --pim=0 -k "$out/cle-1.key"
# Mot de passe de plus de 64 octets (réservoir de 128) et fichier-clé au-delà du Mio lu par VeraCrypt.
seq 300000 >"$work/gros.key"
container long-password 300K vide --hash=SHA-512 --password="$(printf 'é%.0s' {1..50})" --pim=0 -k "$work/gros.key"

# Volume caché : extérieur en SHA-512, caché en Argon2id avec un petit PIM (phrase longue exigée).
if wanted hidden; then
  hidden=(--hash=Argon2id --password='phrase secrète du volume caché' --pim=1 -k '')
  container hidden 2M as_fat --hash=SHA-512 --password='volume extérieur' --pim=0 -k ''
  "${vc[@]}" --create "$out/hidden.hc" --size=1M --encryption=AES --filesystem=none --volume-type=hidden \
    --random-source=/dev/urandom "${hidden[@]}" >/dev/null
  with_volume "$out/hidden.hc" as_fat "${hidden[@]}"
fi

chmod 644 "$out"/*
ls -la "$out"
