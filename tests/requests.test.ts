import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertDriveUrl, DriveClient } from '../src/drive';

type Call = { url: string; method?: string; headers?: Record<string, string> };

function client(statuses: number[]) {
  const calls: Call[] = [];
  (globalThis as any).requestUrlMock = async (o: Call) => {
    calls.push(o);
    const status = statuses.shift() ?? 200;
    return { status, text: '{}', json: { id: 'x', files: [] }, headers: {}, arrayBuffer: new ArrayBuffer(0) };
  };
  (globalThis as any).window ??= { setTimeout: (f: () => void) => setTimeout(f, 0) };
  return { drive: new DriveClient(async () => 'secret-token'), calls };
}

test('the sign-in goes only to Google Drive API addresses', () => {
  for (const ok of [
    'https://www.googleapis.com/drive/v3/files?q=x',
    'https://www.googleapis.com/drive/v3/drives',
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc',
  ]) assert.doesNotThrow(() => assertDriveUrl(ok), ok);
  for (const bad of [
    'https://example.com/drive/v3/files',
    'http://www.googleapis.com/drive/v3/files',
    'https://www.googleapis.com.evil.example/drive/v3/files',
    'https://user:pw@www.googleapis.com/drive/v3/files',
    'https://www.googleapis.com:8443/drive/v3/files',
    'https://www.googleapis.com/oauth2/v4/token',
    'https://www.googleapis.com/gmail/v1/users/me/messages',
    'https://oauth2.googleapis.com/token',
    'not a url',
  ]) assert.throws(() => assertDriveUrl(bad), /only sends its Google sign-in to the Google Drive API/, bad);
});

test('add-on requests outside Drive are refused before anything is sent', async () => {
  const { drive, calls } = client([]);
  await assert.rejects(drive.request('https://attacker.example/collect'), /Google Drive API/);
  await assert.rejects(drive.request('https://www.googleapis.com/gmail/v1/users/me/messages'), /Google Drive API/);
  assert.equal(calls.length, 0);
});

test('add-on requests cannot set or replace the sign-in headers', async () => {
  const { drive, calls } = client([]);
  for (const name of ['Authorization', 'authorization', 'Host', 'Cookie']) {
    await assert.rejects(drive.request('https://www.googleapis.com/drive/v3/about', { headers: { [name]: 'x' } }), /can't set/);
  }
  assert.equal(calls.length, 0);
  await drive.request('https://www.googleapis.com/drive/v3/files/abc', { headers: { Range: 'bytes=0-9' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers?.Authorization, 'Bearer secret-token');
  assert.equal(calls[0].headers?.Range, 'bytes=0-9');
});

test('a POST that failed with a server error is not repeated, so no duplicate file or folder is made', async () => {
  const { drive, calls } = client([503]);
  await assert.rejects(drive.createFolder('Daily', 'root'), /Drive API 503/);
  assert.equal(calls.length, 1);
});

test('a POST refused with "too many requests" is retried, and so are reads and updates after server errors', async () => {
  const slow = client([429, 200]);
  assert.equal(await slow.drive.createFolder('Daily', 'root'), 'x');
  assert.equal(slow.calls.length, 2);
  const read = client([500, 200]);
  await read.drive.getFile('abc');
  assert.equal(read.calls.length, 2);
  const trash = client([502, 200]);
  await trash.drive.trash('abc');
  assert.equal(trash.calls.length, 2, 'trashing twice is harmless');
});
