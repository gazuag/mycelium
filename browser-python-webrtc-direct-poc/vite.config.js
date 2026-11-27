import { readFileSync } from 'node:fs'

import { defineConfig } from 'vite'

const certFile = process.env.TLS_CERT_FILE
const keyFile = process.env.TLS_KEY_FILE
const allowedHost = process.env.VITE_ALLOWED_HOST

if ((certFile == null) !== (keyFile == null)) {
  throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither')
}

const tlsOptions =
  certFile != null && keyFile != null
    ? { cert: readFileSync(certFile), key: readFileSync(keyFile) }
    : undefined

const serverOptions = {
  host: process.env.VITE_HOST ?? '127.0.0.1',
  port: Number(process.env.VITE_PORT ?? 4174),
  strictPort: true,
  ...(allowedHost == null ? {} : { allowedHosts: [allowedHost] }),
  ...(tlsOptions == null ? {} : { https: tlsOptions })
}

export default defineConfig({
  server: serverOptions,
  preview: serverOptions
})
