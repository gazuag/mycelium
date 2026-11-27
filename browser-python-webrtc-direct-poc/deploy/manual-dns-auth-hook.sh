#!/bin/sh
set -eu

state_dir=/home/ig/.local/share/browser-python-webrtc-poc/certbot/challenge

umask 077
mkdir -p "$state_dir"
printf '%s\n' "$CERTBOT_DOMAIN" > "$state_dir/domain"
printf '%s\n' "$CERTBOT_VALIDATION" > "$state_dir/value"
printf '%s\n' "_acme-challenge.$CERTBOT_DOMAIN" > "$state_dir/record-name"
printf '%s\n' 'Waiting for DNS challenge verification.'

while [ ! -f "$state_dir/continue" ]; do
  sleep 2
done

rm -f "$state_dir/continue"
