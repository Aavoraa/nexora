import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeDbError } from '../../server/db.js';

const URL_ = 'postgresql://app:s3cret-pass@ep-cool-1.eu.aws.neon.tech:5432/nexora?sslmode=require';
const err = (code, message = '') => Object.assign(new Error(message), { code });

test('names the likely cause without leaking credentials', () => {
  const cases = [
    [err(undefined), '', /No database is connected/],
    [err(undefined), 'not a url', /not a valid connection string/],
    [err('ECONNREFUSED'), 'postgres://u:p@localhost:5432/x', /localhost/],
    [err('ENOTFOUND'), URL_, /could not be found/],
    [err('28P01', 'password authentication failed for user "app"'), URL_, /user name or password/],
    [err('3D000'), URL_, /does not exist/],
    [err('SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate in certificate chain'), URL_, /uselibpqcompat=true/],
    [err(undefined, 'no pg_hba.conf entry for host, SSL off'), URL_, /sslmode=require/],
    [err('ETIMEDOUT'), URL_, /timed out/],
    [err('42501', 'permission denied for schema public'), URL_, /creating the tables failed: permission denied/],
    [err('EWHAT'), URL_, /EWHAT/],
  ];
  for (const [e, url, re] of cases) {
    const text = describeDbError(e, url);
    assert.match(text, re);
    assert.ok(!text.includes('s3cret-pass') && !text.includes('app:'), `no credentials in: ${text}`);
  }
});
