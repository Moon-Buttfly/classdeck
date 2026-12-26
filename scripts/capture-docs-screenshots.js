const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const { TeacherClassroomServer } = require('../dist/src/core/teacher-server');
const { StudentClassroomClient } = require('../dist/src/core/student-client');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function generateMockThumbDataUrl(win, bgColor, title, lines) {
  const safeJson = JSON.stringify({ bgColor, title, lines });
  return win.webContents.executeJavaScript(`(() => {
    const cfg = ${safeJson};
    const c = document.createElement('canvas');
    c.width = 480;
    c.height = 300;
    const ctx = c.getContext('2d');
    ctx.fillStyle = cfg.bgColor;
    ctx.fillRect(0, 0, 480, 300);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 480, 30);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px "Microsoft YaHei UI", Consolas, sans-serif';
    ctx.fillText(cfg.title, 12, 19);
    ctx.fillStyle = '#ef4444'; ctx.beginPath(); ctx.arc(432, 15, 4, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#f59e0b'; ctx.beginPath(); ctx.arc(446, 15, 4, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#22c55e'; ctx.beginPath(); ctx.arc(460, 15, 4, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#f8fafc';
    ctx.font = '13px Consolas, "Microsoft YaHei UI", monospace';
    let y = 58;
    for (const line of cfg.lines) {
      ctx.fillText(line, 16, y);
      y += 22;
    }
    return c.toDataURL('image/jpeg', 0.85);
  })()`);
}

app.whenReady().then(async () => {
  const outDir = path.resolve(__dirname, '..', 'docs', 'screenshots');
  fs.mkdirSync(outDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classdeck-shot-'));

  const server = new TeacherClassroomServer({
    port: 0,
    enableDiscovery: false,
    roomName: '七年级信息科技 · 1号机房',
    teacherName: '李老师',
    submissionsDir: path.join(tmpDir, 'subs'),
    dataDir: path.join(tmpDir, 'data'),
    licenseStorePath: path.join(tmpDir, 'lic.json'),
  });
  const { port } = await server.start();

  ipcMain.handle('teacher:get-state', () => server.getSnapshot());
  ipcMain.handle('teacher:get-capture-sources', () => []);
  ipcMain.handle('teacher:set-student-focus', () => true);

  const teacherWin = new BrowserWindow({
    width: 1280,
    height: 780,
    show: true,
    backgroundColor: '#F3F5F8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, '..', 'dist', 'src', 'main', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  server.on('state-changed', (snap) => {
    if (!teacherWin.isDestroyed()) teacherWin.webContents.send('teacher:state', snap);
  });
  server.on('student-thumbnail', (p) => {
    if (!teacherWin.isDestroyed()) {
      teacherWin.webContents.send('teacher:student-thumb', {
        studentId: p.studentId,
        dataUrl: `data:image/jpeg;base64,${p.jpegBuffer.toString('base64')}`,
        ts: p.ts,
      });
    }
  });

  await teacherWin.loadFile(
    path.resolve(__dirname, '..', 'dist', 'src', 'renderer', 'teacher.html'),
  );

  const roster = [
    { id: 's1', seat: '01', name: '林知行', mac: 'A4:5E:60:11:22:01', bg: '#1e293b', title: 'IDLE — loop_demo.py', lines: ['for i in range(1, 10):', '    for j in range(1, i + 1):', '        print(f"{j}x{i}={i*j}", end=" ")', '    print()', '', '>>> 运行结果: 1x1=1 ... 9x9=81'] },
    { id: 's2', seat: '02', name: '陈思远', mac: 'A4:5E:60:11:22:02', bg: '#172554', title: 'Scratch 3.0 — 迷宫小车.sb3', lines: ['[当绿旗被点击]', '重复执行:', '  如果 <碰到颜色 红色> 那么', '    右转 90 度', '  移动 5 步'] },
    { id: 's3', seat: '03', name: '周子墨', mac: 'A4:5E:60:11:22:03', bg: '#1e1b4b', title: 'VS Code — index.html', lines: ['<h1>七年级2班信息科技作品展</h1>', '<p>主题：算法与生活</p>', '<section class="gallery">', '  <button>开始演示</button>', '</section>'] },
    { id: 's4', seat: '04', name: '吴雨桐', mac: 'A4:5E:60:11:22:04', bg: '#14532d', title: 'Python — turtle_star.py', lines: ['import turtle', 't = turtle.Turtle()', 't.pencolor("gold")', 'for _ in range(5):', '    t.forward(120)', '    t.right(144)'] },
    { id: 's5', seat: '05', name: '赵明轩', mac: 'A4:5E:60:11:22:05', bg: '#3b0764', title: 'WPS 表格 — 校园气象统计.xlsx', lines: ['日期        温度(C)   湿度(%)', '12月22日     14.2      58', '12月23日     15.8      52', '12月24日     16.1      49', '平均温度:   =AVERAGE(B2:B4)'] },
    { id: 's6', seat: '06', name: '孙嘉怡', mac: 'A4:5E:60:11:22:06', bg: '#1f2937', title: 'Python — prime_check.py', lines: ['def is_prime(n):', '    if n < 2: return False', '    for k in range(2, int(n**0.5)+1):', '        if n % k == 0: return False', '    return True'] },
    { id: 's7', seat: '07', name: '黄浩然', mac: 'A4:5E:60:11:22:07', bg: '#312e81', title: '校内 OJ — 题目104 偶数求和', lines: ['题目 104: 计算 1..100 偶数和', '提交语言: Python 3', '评测结果: Accepted (100 分)', '运行耗时: 12 ms'] },
    { id: 's8', seat: '08', name: '郑语嫣', mac: 'A4:5E:60:11:22:08', bg: '#0f172a', title: 'Python — sort_visual.py', lines: ['scores = [88, 95, 76, 92, 100]', 'scores.sort(reverse=True)', 'print("最高分:", scores[0])', 'print("平均分:", sum(scores)/len(scores))'] },
  ];

  const students = [];
  const sampleHw = path.join(tmpDir, '九九乘法表.py');
  fs.writeFileSync(sampleHw, 'print("done")\n', 'utf8');
  const sampleMat = path.join(tmpDir, '第6课_Python循环结构课件.pptx');
  fs.writeFileSync(sampleMat, 'PPTX-DEMO', 'utf8');

  for (const r of roster) {
    const cli = new StudentClassroomClient({
      profile: {
        studentId: r.id,
        seatNo: r.seat,
        name: r.name,
        className: '七年级2班',
        hostname: `LAB1-PC${r.seat}`,
        macAddress: r.mac,
      },
      downloadDir: path.join(tmpDir, `dl-${r.id}`),
      profileStorePath: path.join(tmpDir, `prof-${r.id}.json`),
      enableDiscovery: false,
    });
    cli.connect('127.0.0.1', port);
    students.push({ cli, meta: r });
  }

  await sleep(800);

  for (const { cli, meta } of students) {
    const dataUrl = await generateMockThumbDataUrl(teacherWin, meta.bg, meta.title, meta.lines);
    const jpegBuf = Buffer.from(dataUrl.replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    cli.sendThumbnailFrame(jpegBuf, 480, 300);
  }

  students[1].cli.setHandRaised(true, '老师，第4行缩进报错怎么改？');
  await students[0].cli.uploadHomeworkFile(sampleHw);
  await students[3].cli.uploadHomeworkFile(sampleHw);
  server.distributeFile(sampleMat, { autoOpen: false });
  server.setInternetControl({ blocked: true, targetStudentIds: ['s7'], blockBrowsers: true });
  students[6].cli.reportInternetStatus(true, 'firewall');
  server.updateProcessPolicy({ enabled: true, mode: 'kill' });
  students[4].cli.reportPolicyAlert({
    matchedProcess: 'steam.exe',
    matchedWindow: '4399小游戏 (命中:4399)',
    actionTaken: 'killed',
  });
  server.startQuiz({
    question: '在 Python 中，range(1, 5) 生成的数字序列包含哪些整数？',
    type: 'single',
    options: [
      { key: 'A', text: '1, 2, 3, 4' },
      { key: 'B', text: '1, 2, 3, 4, 5' },
      { key: 'C', text: '0, 1, 2, 3, 4' },
      { key: 'D', text: '0, 1, 2, 3, 4, 5' },
    ],
    correctKeys: ['A'],
  });

  await sleep(600);

  // Screenshot 1: Teacher Monitor Wall
  const shotWall = await teacherWin.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, 'teacher-wall.png'), shotWall.toPNG());

  // Screenshot 2: Teacher Control & Power
  await teacherWin.webContents.executeJavaScript(
    `document.querySelector('button[data-view="control"]').click()`,
  );
  await sleep(350);
  const shotControl = await teacherWin.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, 'teacher-control.png'), shotControl.toPNG());

  // Screenshot 3: Student Panel
  const stuMain = students[0].cli;
  ipcMain.handle('student:get-state', () => stuMain.getSnapshot());
  ipcMain.handle('student:get-auto-launch', () => true);
  ipcMain.handle('student:get-screen-source', () => null);

  const studentWin = new BrowserWindow({
    width: 400,
    height: 640,
    show: true,
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.resolve(__dirname, '..', 'dist', 'src', 'main', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await studentWin.loadFile(
    path.resolve(__dirname, '..', 'dist', 'src', 'renderer', 'student.html'),
  );
  await sleep(500);
  const shotStudent = await studentWin.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, 'student-panel.png'), shotStudent.toPNG());

  studentWin.destroy();
  teacherWin.destroy();
  for (const { cli } of students) await cli.stop();
  await server.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  app.exit(0);
});
