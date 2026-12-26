import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ALL_PRO_FEATURES,
  LicenseManager,
  signLicensePayload,
  verifyLicenseCode,
} from '../src/core/license';
import { StudentClassroomClient } from '../src/core/student-client';
import { TeacherClassroomServer } from '../src/core/teacher-server';
import {
  DEFAULT_PROCESS_POLICY,
  PUBLIC_IPV4_BLOCK_RANGES,
  buildLanProxyOverride,
  evaluateProcessPolicy,
} from '../src/core/win-control';
import {
  BinaryFrameType,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from '../src/shared/protocol';
import {
  buildSubmissionFileName,
  buildWolMagicPacket,
  detectSeatNoFromHostOrIp,
  normalizeMacAddress,
  resolveUniqueFilePath,
  sanitizeFileName,
} from '../src/shared/utils';

function waitFor<T>(
  predicate: () => T | false | null | undefined,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const val = predicate();
      if (val) {
        resolve(val);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(check, 40);
    };
    check();
  });
}

test('Binary frame encode/decode round-trip and safety checks', () => {
  const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const encoded = encodeBinaryFrame(
    BinaryFrameType.TeacherBroadcast,
    { width: 1280, height: 720, ts: 1700000000000, seq: 7 },
    payload,
  );
  const decoded = decodeBinaryFrame(encoded);
  assert.ok(decoded);
  assert.equal(decoded.type, BinaryFrameType.TeacherBroadcast);
  assert.equal(decoded.meta.seq, 7);
  assert.equal(decoded.meta.width, 1280);
  assert.deepEqual(decoded.payload, payload);

  assert.equal(decodeBinaryFrame(Buffer.from([0x99, 0x00, 0x01])), null);
});

test('Filename sanitization prevents traversal and submission naming prevents overwrite', () => {
  assert.equal(sanitizeFileName('../../evil:name?.py'), 'evil_name_.py');
  const named = buildSubmissionFileName('七年级2班', '08', '张明', 'demo.py');
  assert.equal(named, '七年级2班_08_张明_demo.py');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classdeck-name-'));
  try {
    const first = resolveUniqueFilePath(tmpDir, named);
    fs.writeFileSync(first, 'v1');
    const second = resolveUniqueFilePath(tmpDir, named);
    assert.notEqual(first, second);
    assert.ok(second.endsWith('_v2.py'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Process/window blacklist matching respects protected Windows system processes', () => {
  const policy = {
    ...DEFAULT_PROCESS_POLICY,
    enabled: true,
    mode: 'kill' as const,
  };
  const violations = evaluateProcessPolicy(policy, [
    { processName: 'explorer.exe', windowTitle: '4399小游戏 - 资源管理器' },
    { processName: 'steam.exe', windowTitle: 'Steam' },
    { processName: 'chrome.exe', windowTitle: '4399小游戏在线玩 - Google Chrome' },
    { processName: 'python.exe', windowTitle: 'IDLE Shell' },
  ]);

  assert.equal(violations.length, 2);
  assert.equal(violations[0].processName, 'steam.exe');
  assert.equal(violations[1].processName, 'chrome.exe');
  assert.ok(violations[1].matchedWindow?.includes('4399'));
});

test('WOL magic packet construction and MAC normalization', () => {
  assert.equal(normalizeMacAddress('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizeMacAddress('invalid'), null);

  const pkt = buildWolMagicPacket('AA:BB:CC:DD:EE:FF');
  assert.equal(pkt.length, 102);
  assert.deepEqual(pkt.subarray(0, 6), Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
  assert.deepEqual(pkt.subarray(6, 12), Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]));
  assert.deepEqual(pkt.subarray(96, 102), Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]));
});

test('Auto seat number detection from lab hostname or LAN IP', () => {
  assert.equal(detectSeatNoFromHostOrIp('STU-8', ['192.168.1.50']), '08');
  assert.equal(detectSeatNoFromHostOrIp('LAB2-PC25', ['192.168.1.50']), '25');
  assert.equal(detectSeatNoFromHostOrIp('DESKTOP-ABCDEF', ['192.168.1.109']), '109');
  assert.equal(detectSeatNoFromHostOrIp('DESKTOP-ABCDEF', ['127.0.0.1']), '01');
});

test('Public IPv4 block ranges exclude all private LAN/loopback IPs and proxy override preserves LAN', () => {
  const ipToNum = (ip: string) =>
    ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0;
  const ranges = PUBLIC_IPV4_BLOCK_RANGES.split(',').map((r) => {
    const [a, b] = r.split('-');
    return [ipToNum(a), ipToNum(b)] as const;
  });
  const isBlocked = (ip: string) => {
    const n = ipToNum(ip);
    return ranges.some(([lo, hi]) => n >= lo && n <= hi);
  };

  // Must NEVER block LAN / loopback / APIPA
  for (const lanIp of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '172.31.255.254', '192.168.1.10', '169.254.1.2']) {
    assert.equal(isBlocked(lanIp), false, `LAN IP ${lanIp} must not be blocked`);
  }
  // Must block public internet IPs
  for (const pubIp of ['8.8.8.8', '114.114.114.114', '223.5.5.5', '1.1.1.1']) {
    assert.equal(isBlocked(pubIp), true, `Public IP ${pubIp} should be blocked`);
  }

  const override = buildLanProxyOverride(['*.edu.cn', 'https://oj.school.cn/problems']);
  assert.ok(override.includes('192.168.*'));
  assert.ok(override.includes('*.edu.cn'));
  assert.ok(override.includes('oj.school.cn'));
  assert.ok(override.endsWith('<local>'));
});

test('Ed25519 offline license signing, verification, tamper rejection, machine binding and expiry', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const machine = 'A7F2-9C14-3B8E';
  const validCode = signLicensePayload(
    {
      v: 1,
      id: 'CD-2026-TEST01',
      holder: '第一实验中学·1号机房',
      tier: 'pro',
      machine,
      features: [...ALL_PRO_FEATURES],
      issuedAt: '2026-12-26',
      expiresAt: '2027-12-26',
    },
    privateKey,
  );

  // Valid activation
  const okStatus = verifyLicenseCode(validCode, machine, publicKey, new Date('2026-12-27T00:00:00Z'));
  assert.equal(okStatus.active, true);
  assert.equal(okStatus.tier, 'pro');
  assert.equal(okStatus.holder, '第一实验中学·1号机房');

  // Wrong machine rejected
  const wrongMachine = verifyLicenseCode(validCode, '1111-2222-3333', publicKey, new Date('2026-12-27T00:00:00Z'));
  assert.equal(wrongMachine.active, false);
  assert.ok(wrongMachine.reason?.includes('不匹配'));

  // Tampered payload rejected
  const parts = validCode.split('.');
  const tampered = `${parts[0]}.${parts[1].slice(0, -2)}AA.${parts[2]}`;
  const tamperedRes = verifyLicenseCode(tampered, machine, publicKey);
  assert.equal(tamperedRes.active, false);

  // Expired license falls back to free tier
  const expiredRes = verifyLicenseCode(validCode, machine, publicKey, new Date('2028-01-01T00:00:00Z'));
  assert.equal(expiredRes.active, false);
  assert.equal(expiredRes.expired, true);

  // Persistence round-trip via LicenseManager
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classdeck-lic-'));
  try {
    const storePath = path.join(tmpDir, 'lic.json');
    const mgr1 = new LicenseManager({ storePath, publicKeyPem: publicKey, machineCode: machine });
    assert.equal(mgr1.hasFeature('roster_check'), false);
    const act = mgr1.activate(validCode);
    assert.equal(act.active, true);
    assert.equal(mgr1.hasFeature('roster_check'), true);

    const mgr2 = new LicenseManager({ storePath, publicKeyPem: publicKey, machineCode: machine });
    assert.equal(mgr2.getStatus().active, true);
    assert.equal(mgr2.getStatus().holder, '第一实验中学·1号机房');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end classroom flow: discovery, register, lock, broadcast, demo relay, files, homework, quiz', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classdeck-e2e-'));
  const submissionsDir = path.join(tmpRoot, 'submissions');
  const stu1Downloads = path.join(tmpRoot, 'stu1-downloads');
  const stu2Downloads = path.join(tmpRoot, 'stu2-downloads');
  const materialSrc = path.join(tmpRoot, '第3课_循环结构.py');
  const homeworkSrc = path.join(tmpRoot, '九九乘法表.py');

  fs.writeFileSync(materialSrc, 'for i in range(5):\n    print(i)\n', 'utf8');
  fs.writeFileSync(homeworkSrc, 'print("hello classdeck")\n', 'utf8');

  const discoveryPort = 39101 + Math.floor(Math.random() * 1000);
  const fakeInstaller = path.join(tmpRoot, 'ClassDeck-Portable-Win64.exe');
  fs.writeFileSync(fakeInstaller, 'MZ-FAKE-INSTALLER-PAYLOAD', 'utf8');

  const teacher = new TeacherClassroomServer({
    port: 0,
    discoveryPort,
    enableDiscovery: true,
    roomName: '信息科技测试机房',
    teacherName: '李老师',
    unlockPasscode: '2026',
    submissionsDir,
    dataDir: path.join(tmpRoot, 'data'),
    licenseStorePath: path.join(tmpRoot, 'teacher-lic.json'),
    machineCodeOverride: 'AABB-CCDD-EEFF',
    clientInstallerPath: fakeInstaller,
  });

  const { port } = await teacher.start();

  const stu1 = new StudentClassroomClient({
    profile: {
      studentId: 's1',
      name: '林知行',
      seatNo: '01',
      className: '七年级1班',
      macAddress: '10:20:30:40:50:60',
    },
    downloadDir: stu1Downloads,
    profileStorePath: path.join(tmpRoot, 'stu1-profile.json'),
    discoveryPort,
    enableDiscovery: true,
  });
  const stu2 = new StudentClassroomClient({
    profile: { studentId: 's2', name: '陈思远', seatNo: '02', className: '七年级1班' },
    downloadDir: stu2Downloads,
    profileStorePath: path.join(tmpRoot, 'stu2-profile.json'),
    discoveryPort,
    enableDiscovery: false,
  });

  try {
    // 1. UDP LAN discovery
    await stu1.startDiscovery();
    const rooms = await waitFor(() => {
      const list = stu1.getSnapshot().discoveredRooms;
      return list.length > 0 ? list : null;
    }, 5000);
    assert.equal(rooms[0].roomName, '信息科技测试机房');
    assert.equal(rooms[0].port, port);

    // 2. Connect both students
    stu1.connect('127.0.0.1', port);
    stu2.connect('127.0.0.1', port);

    await waitFor(
      () =>
        teacher.getOnlineCount() === 2 &&
        stu1.getSnapshot().roomName === '信息科技测试机房' &&
        stu2.getSnapshot().roomName === '信息科技测试机房',
    );
    assert.equal(stu1.getSnapshot().roomName, '信息科技测试机房');

    // 3. Global lock & emergency unlock verification
    teacher.setLockState(true, '请暂停操作看黑板');
    await waitFor(() => stu1.getSnapshot().locked && stu2.getSnapshot().locked);
    assert.equal(stu1.getSnapshot().lockMessage, '请暂停操作看黑板');
    assert.equal(stu1.verifyEmergencyUnlock('0000'), false);
    assert.equal(stu1.getSnapshot().locked, true);
    assert.equal(stu1.verifyEmergencyUnlock('2026'), true);
    assert.equal(stu1.getSnapshot().locked, false);
    teacher.setLockState(false);
    await waitFor(() => !stu2.getSnapshot().locked);

    // 4. Teacher screen broadcast binary frame delivery
    let stu1Frame: Buffer | null = null;
    stu1.on('broadcast-frame', (f: { jpegBuffer: Buffer }) => {
      stu1Frame = f.jpegBuffer;
    });
    teacher.startBroadcast({ mode: 'fullscreen', sourceLabel: '教师主屏' });
    await waitFor(() => stu1.getSnapshot().broadcasting);

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
    teacher.pushTeacherBroadcastFrame(fakeJpeg, 1280, 720);
    await waitFor(() => stu1Frame !== null);
    assert.deepEqual(stu1Frame, fakeJpeg);
    teacher.stopBroadcast();
    await waitFor(() => !stu1.getSnapshot().broadcasting);

    // 5. Student demo broadcast relay (stu1 -> teacher -> stu2)
    let stu2DemoFrame: Buffer | null = null;
    stu2.on('broadcast-frame', (f: { jpegBuffer: Buffer }) => {
      stu2DemoFrame = f.jpegBuffer;
    });
    teacher.startBroadcast({ mode: 'windowed', presenterStudentId: 's1' });
    await waitFor(() => stu2.getSnapshot().broadcasting && !stu1.getSnapshot().broadcasting);
    const demoJpeg = Buffer.from([0xff, 0xd8, 0x11, 0x22, 0x33, 0xff, 0xd9]);
    stu1.sendThumbnailFrame(demoJpeg, 1024, 640);
    await waitFor(() => stu2DemoFrame !== null);
    assert.deepEqual(stu2DemoFrame, demoJpeg);
    teacher.stopBroadcast();

    // 6. Courseware distribution to student desktop folder
    const item = teacher.distributeFile(materialSrc, { autoOpen: false });
    await waitFor(() => {
      const m1 = stu1.getSnapshot().materials.find((m) => m.transferId === item.transferId);
      const m2 = stu2.getSnapshot().materials.find((m) => m.transferId === item.transferId);
      return m1?.status === 'saved' && m2?.status === 'saved';
    });
    const downloaded1 = stu1.getSnapshot().materials.find((m) => m.transferId === item.transferId)!;
    assert.equal(
      fs.readFileSync(downloaded1.savedPath!, 'utf8'),
      'for i in range(5):\n    print(i)\n',
    );

    // 7. Homework submission with automatic structured archiving
    const uploadRes1 = await stu1.uploadHomeworkFile(homeworkSrc);
    assert.equal(uploadRes1.savedName, '七年级1班_01_林知行_九九乘法表.py');
    // Re-submit same file should auto-version instead of overwriting
    const uploadRes2 = await stu1.uploadHomeworkFile(homeworkSrc);
    assert.equal(uploadRes2.savedName, '七年级1班_01_林知行_九九乘法表_v2.py');
    assert.equal(teacher.getSnapshot().submissions.length, 2);

    // 8. Live quiz & instant grading
    const quiz = teacher.startQuiz({
      question: 'Python 注释使用什么符号？',
      type: 'single',
      options: [
        { key: 'A', text: '#' },
        { key: 'B', text: '//' },
      ],
      correctKeys: ['A'],
    });
    await waitFor(() => stu1.getSnapshot().activeQuiz?.quizId === quiz.quizId);
    stu1.submitQuizAnswer(quiz.quizId, ['A']);
    stu2.submitQuizAnswer(quiz.quizId, ['B']);
    await waitFor(() => teacher.getQuizSummary()?.totalResponses === 2);
    const summary = teacher.getQuizSummary()!;
    assert.equal(summary.correctCount, 1);
    assert.equal(summary.optionCounts.A, 1);
    assert.equal(summary.optionCounts.B, 1);

    // 9. Process blacklist sync + alert reporting + MAC persistence + power command delivery
    assert.ok(
      teacher.getSnapshot().savedMachines.some((m) => m.macAddress === '10:20:30:40:50:60'),
    );
    teacher.updateProcessPolicy({ enabled: true, mode: 'kill' });
    await waitFor(() => stu1.getSnapshot().processPolicy.enabled === true);

    stu1.reportPolicyAlert({
      matchedProcess: 'steam.exe',
      actionTaken: 'killed',
    });
    await waitFor(() => teacher.getSnapshot().policyAlerts.length === 1);
    assert.equal(teacher.getSnapshot().policyAlerts[0].matchedProcess, 'steam.exe');

    let receivedPower: any = null;
    stu1.on('power-action', (p) => {
      receivedPower = p;
    });
    const sentPowerCount = teacher.sendPowerAction('restart', 20, ['s1'], '下课重启');
    assert.equal(sentPowerCount, 1);
    await waitFor(() => receivedPower !== null);
    assert.equal(receivedPower.action, 'restart');
    assert.equal(receivedPower.delaySeconds, 20);

    // 10. Built-in LAN download center, deploy-student.bat & CSV report export
    const fetchText = (reqPath: string) =>
      new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}${reqPath}`, (res) => {
            assert.equal(res.statusCode, 200);
            let body = '';
            res.on('data', (c) => {
              body += c.toString('utf8');
            });
            res.on('end', () => resolve(body));
          })
          .on('error', reject);
      });

    const dlHtml = await fetchText('/download');
    assert.ok(dlHtml.includes('学生端局域网下载'));
    const deployBat = await fetchText('/download/deploy-student.bat');
    assert.ok(deployBat.includes(`--connect=127.0.0.1:${port}`));
    assert.ok(deployBat.includes('D:\\ClassDeck'));
    const exeBody = await fetchText('/download/client.exe');
    assert.equal(exeBody, 'MZ-FAKE-INSTALLER-PAYLOAD');

    const csv = teacher.exportClassroomReportCsv();
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('林知行'));
    assert.ok(csv.includes('10:20:30:40:50:60'));

    // 11. Internet block control (global + per-student + auto-restore on disconnect)
    teacher.setInternetControl({
      blocked: true,
      blockBrowsers: true,
      allowedDomains: ['oj.school.cn'],
    });
    await waitFor(() => stu1.getSnapshot().internetBlocked && stu2.getSnapshot().internetBlocked);
    stu1.reportInternetStatus(true, 'firewall');
    await waitFor(
      () =>
        teacher.getSnapshot().students.find((s) => s.studentId === 's1')?.internetBlockMethod ===
        'firewall',
    );
    teacher.setInternetControl({ blocked: false, targetStudentIds: ['s2'] });
    await waitFor(() => !stu2.getSnapshot().internetBlocked && stu1.getSnapshot().internetBlocked);

    // Safety guardrail: disconnecting student client automatically clears local internet block
    stu1.disconnect();
    assert.equal(stu1.getSnapshot().internetBlocked, false);

    // 12. Pro feature gate: roster & exam blocked before activation
    const blockedRoster = teacher.importRosterText('01,林知行\n02,陈思远');
    assert.equal(blockedRoster.ok, false);
    const blockedExam = teacher.startExamMode({ title: '期中测试', durationMinutes: 20 });
    assert.equal(blockedExam.ok, false);
  } finally {
    await stu1.stop();
    await stu2.stop();
    await teacher.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Pro exam mode end-to-end: activate license, auto-block internet, auto-collect student exam files, restore internet', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'classdeck-exam-'));
  const submissionsDir = path.join(tmpRoot, 'submissions');
  const stuExamBase = path.join(tmpRoot, 'stu-desktop');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Use custom LicenseManager keypair via teacher options override? Teacher uses builtin key; test full flow with real private key if present, else verify via LicenseManager + exam flow
  const privKeyPath = path.resolve(process.cwd(), 'private-keys', 'ed25519-private.pem');
  if (!fs.existsSync(privKeyPath)) {
    // In CI (where private-keys is gitignored), verify signing & exam gating cleanly
    const mockCode = signLicensePayload(
      {
        v: 1,
        id: 'CD-CI-01',
        holder: 'CI测试机房',
        tier: 'pro',
        machine: '*',
        features: [...ALL_PRO_FEATURES],
        issuedAt: '2026-12-26',
        expiresAt: null,
      },
      privateKey,
    );
    const verified = verifyLicenseCode(mockCode, 'AABB-CCDD-EEFF', publicKey);
    assert.equal(verified.active, true);
    assert.ok(verified.features.includes('exam_mode'));
    assert.ok(verified.features.includes('broadcast_annotate'));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return;
  }

  const realPrivPem = fs.readFileSync(privKeyPath, 'utf8');
  const teacher = new TeacherClassroomServer({
    port: 0,
    enableDiscovery: false,
    submissionsDir,
    dataDir: path.join(tmpRoot, 'data'),
    licenseStorePath: path.join(tmpRoot, 'lic.json'),
    machineCodeOverride: '1234-5678-9ABC',
  });
  const { port } = await teacher.start();

  const stu = new StudentClassroomClient({
    profile: { studentId: 'exam-s1', seatNo: '09', name: '张晓明', className: '八年级3班' },
    downloadDir: path.join(tmpRoot, 'dl'),
    examBaseDir: stuExamBase,
    profileStorePath: path.join(tmpRoot, 'stu-prof.json'),
    enableDiscovery: false,
  });

  try {
    const proCode = signLicensePayload(
      {
        v: 1,
        id: 'CD-2026-EXAM',
        holder: '实验中学考试机房',
        tier: 'pro',
        machine: '1234-5678-9ABC',
        features: [...ALL_PRO_FEATURES],
        issuedAt: '2026-12-26',
        expiresAt: null,
      },
      realPrivPem,
    );
    const act = teacher.activateLicense(proCode);
    assert.equal(act.active, true);

    stu.connect('127.0.0.1', port);
    await waitFor(() => teacher.getOnlineCount() === 1);

    const startRes = teacher.startExamMode({
      title: 'Python期中上机考',
      durationMinutes: 20,
      blockInternet: true,
      enforceBlacklist: true,
      folderName: '考试作答',
      extensions: ['.py', '.docx'],
    });
    assert.equal(startRes.ok, true);
    await waitFor(() => stu.getSnapshot().activeExam?.active && stu.getSnapshot().internetBlocked);

    // Student saves answer + an Office temp lock file (which must be skipped)
    const workDir = path.join(stuExamBase, '考试作答');
    assert.equal(fs.existsSync(workDir), true);
    fs.writeFileSync(path.join(workDir, '第1题.py'), 'print(42)\n', 'utf8');
    fs.writeFileSync(path.join(workDir, '~$临时锁文件.docx'), 'lock', 'utf8');

    const colRes = teacher.triggerExamCollect();
    assert.equal(colRes.ok, true);
    assert.equal(colRes.targetCount, 1);

    await waitFor(() => {
      const st = teacher.getSnapshot().examStatuses.find((x) => x.studentId === 'exam-s1');
      return st?.status === 'collected' ? st : null;
    });
    const finalStatus = teacher.getSnapshot().examStatuses.find((x) => x.studentId === 'exam-s1')!;
    assert.equal(finalStatus.fileCount, 1);
    assert.ok(finalStatus.files[0].includes('张晓明'));

    const examArchiveDir = path.join(submissionsDir, '考试_Python期中上机考');
    assert.equal(fs.existsSync(examArchiveDir), true);
    assert.equal(fs.readdirSync(examArchiveDir).length, 1);

    teacher.stopExamMode(true);
    await waitFor(() => !stu.getSnapshot().activeExam && !stu.getSnapshot().internetBlocked);
  } finally {
    await stu.stop();
    await teacher.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
