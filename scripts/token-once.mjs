/** Child process for the refresh race test: demand one token, print its length. */
import { currentAccessToken } from '../lib/tripo.mjs'

try {
  const token = await currentAccessToken({})
  console.log(`OK ${token.length}`)
} catch (error) {
  console.error(`ERR ${error?.message ?? error}`)
  process.exit(1)
}
