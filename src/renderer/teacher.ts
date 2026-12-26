(() => {
  const api = (window as any).classdeck.teacher;

  interface StudentItem {
    studentId: string;
    name: string;
    seatNo: string;
    className: string;
    hostname: string;
    ip: string;
    macAddress?: string;
    online: boolean;
    locked: boolean;
    internetBlocked?: boolean;
    internetBlockMethod?: string;
    handRaised: boolean;
    handNote: string;
    submissionCount: number;
    alertCount?: number;
    lastAlertText?: string;
    fileStatuses: Record<string, { status: string }>;
  }

  let state: any = null;
  const thumbs = new Map<string, string>();
  const selectedIds = new Set<string>();
  let focusedStudentId: string | null = null;
  let captureSources: Array<{ id: string; name: string; isScreen: boolean; thumbnail: string }> = [];
  let selectedSourceId: string | null = null;
  let activeStream: MediaStream | null = null;
  let captureTimer: number | null = null;
  let toastTimer: number | null = null;

  // Broadcast real-time annotation state (PRO)
  interface AnnotStroke {
    tool: 'pen' | 'rect';
    color: string;
    points: Array<{ x: number; y: number }>;
  }
  let annotEnabled = false;
  let annotTool: 'pen' | 'rect' | 'laser' = 'pen';
  let annotColor = '#ef4444';
  const annotStrokes: AnnotStroke[] = [];
  let activeStroke: AnnotStroke | null = null;
  let laserPos: { x: number; y: number } | null = null;

  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  function showToast(text: string) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => el.classList.remove('show'), 2600);
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatTime(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function escapeHtml(s: string): string {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Navigation switching
  document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const target = btn.dataset.view;
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      $(`view-${target}`).classList.add('active');
      if (target === 'broadcast') {
        void loadCaptureSources();
      }
    });
  });

  // Topbar copy address
  $('hdrAddress').addEventListener('click', () => {
    const addr = $('hdrAddress').textContent || '';
    navigator.clipboard?.writeText(addr).catch(() => {});
    showToast(`已复制教师机地址：${addr}`);
  });

  // Broadcast capture pipeline
  async function loadCaptureSources() {
    captureSources = await api.getCaptureSources();
    if (!selectedSourceId && captureSources.length > 0) {
      const screenSrc = captureSources.find((s) => s.isScreen) || captureSources[0];
      selectedSourceId = screenSrc.id;
    }
    renderCaptureSources();
  }

  function renderCaptureSources() {
    const wrap = $('sourceList');
    wrap.innerHTML = '';
    for (const src of captureSources) {
      const div = document.createElement('div');
      div.className = `source-item${src.id === selectedSourceId ? ' active' : ''}`;
      div.innerHTML = `
        <img src="${src.thumbnail}" alt="" />
        <div style="min-width:0">
          <div style="font-weight:600;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(src.name)}</div>
          <div style="font-size:11.5px;color:var(--text-muted)">${src.isScreen ? '整个显示器屏幕' : '应用程序窗口'}</div>
        </div>
      `;
      div.addEventListener('click', () => {
        selectedSourceId = src.id;
        renderCaptureSources();
      });
      wrap.appendChild(div);
    }
  }

  async function startTeacherScreenBroadcast() {
    if (!selectedSourceId) {
      await loadCaptureSources();
    }
    if (!selectedSourceId) {
      showToast('未检测到可用的屏幕画面源');
      return;
    }
    stopLocalCapture();

    try {
      const stream = await (navigator.mediaDevices as any).getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: selectedSourceId,
            maxWidth: 1280,
            maxHeight: 800,
            maxFrameRate: 15,
          },
        },
      });
      activeStream = stream;
      const video = $<HTMLVideoElement>('broadcastPreviewVideo');
      video.srcObject = stream;
      await video.play();

      const mode = $<HTMLSelectElement>('broadcastModeSelect').value;
      const fps = Number($<HTMLSelectElement>('broadcastFpsSelect').value) || 10;
      const srcObj = captureSources.find((s) => s.id === selectedSourceId);
      const targets = selectedIds.size > 0 ? Array.from(selectedIds) : undefined;

      await api.startBroadcast({
        mode,
        sourceLabel: srcObj?.name || '教师主屏幕',
        targetStudentIds: targets,
      });

      const canvas = $<HTMLCanvasElement>('captureCanvas');
      const ctx = canvas.getContext('2d');
      let encoding = false;

      captureTimer = window.setInterval(() => {
        if (!ctx || encoding || video.videoWidth === 0) return;
        encoding = true;
        const maxW = 1280;
        const scale = Math.min(1, maxW / video.videoWidth);
        const w = Math.round(video.videoWidth * scale);
        const h = Math.round(video.videoHeight * scale);
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        ctx.drawImage(video, 0, 0, w, h);
        // Composite Pro real-time annotations onto outgoing broadcast frame (0 drift!)
        if (annotStrokes.length > 0 || activeStroke || laserPos) {
          const annotCanvas = $<HTMLCanvasElement>('annotationCanvas');
          ctx.drawImage(annotCanvas, 0, 0, w, h);
        }
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              encoding = false;
              return;
            }
            blob
              .arrayBuffer()
              .then((buf) => {
                api.pushBroadcastFrame(buf, w, h);
              })
              .finally(() => {
                encoding = false;
              });
          },
          'image/jpeg',
          0.68,
        );
      }, Math.round(1000 / fps));

      showToast('已开始屏幕广播');
    } catch (err: any) {
      showToast(`无法采集屏幕：${err?.message || err}`);
    }
  }

  function stopLocalCapture() {
    if (captureTimer) {
      window.clearInterval(captureTimer);
      captureTimer = null;
    }
    if (activeStream) {
      activeStream.getTracks().forEach((t) => t.stop());
      activeStream = null;
    }
    const video = $<HTMLVideoElement>('broadcastPreviewVideo');
    video.srcObject = null;
  }

  async function stopAnyBroadcast() {
    stopLocalCapture();
    await api.stopBroadcast();
    showToast('已结束屏幕广播');
  }

  // Topbar quick actions
  $('btnQuickBroadcast').addEventListener('click', () => {
    if (state?.broadcasting) {
      void stopAnyBroadcast();
    } else {
      void startTeacherScreenBroadcast();
    }
  });

  $('btnStudioStart').addEventListener('click', () => void startTeacherScreenBroadcast());
  $('btnStudioStop').addEventListener('click', () => void stopAnyBroadcast());
  $('btnRefreshSources').addEventListener('click', () => void loadCaptureSources());

  // Pro Broadcast Annotation Canvas Controls
  function redrawAnnotations() {
    const canvas = $<HTMLCanvasElement>('annotationCanvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const drawStroke = (s: AnnotStroke) => {
      if (s.points.length < 1) return;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (s.tool === 'rect' && s.points.length >= 2) {
        const p0 = s.points[0];
        const p1 = s.points[s.points.length - 1];
        ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      } else {
        ctx.beginPath();
        ctx.moveTo(s.points[0].x, s.points[0].y);
        for (let i = 1; i < s.points.length; i += 1) {
          ctx.lineTo(s.points[i].x, s.points[i].y);
        }
        ctx.stroke();
      }
    };

    for (const s of annotStrokes) drawStroke(s);
    if (activeStroke) drawStroke(activeStroke);
    if (laserPos) {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.32)';
      ctx.beginPath();
      ctx.arc(laserPos.x, laserPos.y, 16, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(laserPos.x, laserPos.y, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function getCanvasCoords(e: MouseEvent): { x: number; y: number } {
    const canvas = $<HTMLCanvasElement>('annotationCanvas');
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
  }

  const annotCanvasEl = $<HTMLCanvasElement>('annotationCanvas');
  annotCanvasEl.addEventListener('mousedown', (e) => {
    if (!annotEnabled) return;
    const pt = getCanvasCoords(e);
    if (annotTool === 'laser') {
      laserPos = pt;
      redrawAnnotations();
      return;
    }
    activeStroke = { tool: annotTool, color: annotColor, points: [pt] };
    redrawAnnotations();
  });
  annotCanvasEl.addEventListener('mousemove', (e) => {
    if (!annotEnabled) return;
    const pt = getCanvasCoords(e);
    if (annotTool === 'laser') {
      laserPos = pt;
      redrawAnnotations();
      return;
    }
    if (!activeStroke) return;
    activeStroke.points.push(pt);
    redrawAnnotations();
  });
  window.addEventListener('mouseup', () => {
    if (activeStroke) {
      annotStrokes.push(activeStroke);
      activeStroke = null;
      redrawAnnotations();
    }
  });
  annotCanvasEl.addEventListener('mouseleave', () => {
    if (laserPos) {
      laserPos = null;
      redrawAnnotations();
    }
  });

  $('btnToggleAnnot').addEventListener('click', () => {
    if (!state?.license?.active) {
      showToast('广播实时画笔批注为专业版 (Pro) 功能，请先激活授权');
      openLicenseModal();
      return;
    }
    annotEnabled = !annotEnabled;
    annotCanvasEl.classList.toggle('drawing', annotEnabled);
    $('btnToggleAnnot').textContent = annotEnabled ? '关闭画笔批注' : '开启画笔批注 PRO';
    $('btnToggleAnnot').className = annotEnabled ? 'btn-danger btn-sm' : 'btn-sm';
    if (!annotEnabled) {
      laserPos = null;
      redrawAnnotations();
    }
  });

  $('selAnnotTool').addEventListener('change', () => {
    annotTool = $<HTMLSelectElement>('selAnnotTool').value as 'pen' | 'rect' | 'laser';
    laserPos = null;
    redrawAnnotations();
  });

  document.querySelectorAll<HTMLButtonElement>('.color-dot').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.color-dot').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      annotColor = btn.dataset.color || '#ef4444';
    });
  });

  $('btnAnnotUndo').addEventListener('click', () => {
    annotStrokes.pop();
    redrawAnnotations();
  });
  $('btnAnnotClear').addEventListener('click', () => {
    annotStrokes.length = 0;
    activeStroke = null;
    laserPos = null;
    redrawAnnotations();
  });

  // Pro Exam Mode Controls
  $('btnStartExam').addEventListener('click', async () => {
    const title = $<HTMLInputElement>('inpExamTitle').value.trim();
    const durationMinutes = Number($<HTMLInputElement>('inpExamMinutes').value) || 30;
    const folderName = $<HTMLInputElement>('inpExamFolder').value.trim() || '考试作答';
    const extensions = $<HTMLInputElement>('inpExamExts')
      .value.split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await api.startExamMode({
      title,
      durationMinutes,
      folderName,
      extensions,
      blockInternet: $<HTMLInputElement>('chkExamBlockNet').checked,
      enforceBlacklist: $<HTMLInputElement>('chkExamBlacklist').checked,
    });
    if (!res.ok) {
      showToast(res.error || '需要专业版授权');
      openLicenseModal();
      return;
    }
    showToast(`上机考试已开始：${res.exam.title}`);
  });

  $('btnCollectExamNow').addEventListener('click', async () => {
    const res = await api.triggerExamCollect();
    if (!res.ok) {
      showToast(res.error || '无法收卷');
      return;
    }
    showToast(`已向 ${res.targetCount} 台在线学生机下发自动收卷指令`);
  });

  $('btnStopExam').addEventListener('click', async () => {
    if (!window.confirm('确认结束当前上机考试并恢复全班上网吗？')) return;
    await api.stopExamMode(true);
    showToast('已结束上机考试并恢复全班上网');
  });

  // Tick exam countdown every second
  window.setInterval(() => {
    if (state?.activeExam?.active) {
      renderExamCountdown();
    }
  }, 1000);

  $('btnQuickLock').addEventListener('click', async () => {
    const nextLocked = !state?.globalLocked;
    const msg = $<HTMLInputElement>('lockMsgInput').value.trim();
    await api.setLock(nextLocked, msg);
    showToast(nextLocked ? '已开启全员黑屏肃静' : '已解除全员锁屏');
  });

  function readInternetControlOpts() {
    const blockBrowsers = $<HTMLInputElement>('chkBlockBrowsers').checked;
    const allowedDomains = $<HTMLInputElement>('inpAllowedDomains')
      .value.split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { blockBrowsers, allowedDomains };
  }

  $('btnQuickNetBlock').addEventListener('click', async () => {
    const nextBlocked = !state?.globalInternetBlocked;
    await api.setInternetControl({ blocked: nextBlocked, ...readInternetControlOpts() });
    showToast(nextBlocked ? '已开启全员禁止上网（局域网教学正常）' : '已恢复全员正常上网');
  });

  $('btnNetBlockAll').addEventListener('click', async () => {
    await api.setInternetControl({ blocked: true, ...readInternetControlOpts() });
    showToast('已开启全员禁止上网');
  });

  $('btnNetAllowAll').addEventListener('click', async () => {
    await api.setInternetControl({ blocked: false, ...readInternetControlOpts() });
    showToast('已恢复全员正常上网');
  });

  $('btnQuickFile').addEventListener('click', async () => {
    const items = await api.pickAndDistributeFile(false);
    if (items?.length) showToast(`已下发 ${items.length} 个课件文件`);
  });

  $('btnQuickRoll').addEventListener('click', async () => {
    const picked = await api.rollCall();
    if (!picked) {
      showToast('当前没有在线学生可供点名');
    } else {
      showToast(`随机点名抽中：${picked.seatNo}号 ${picked.name}`);
    }
  });

  $('btnSpawnDemo').addEventListener('click', async () => {
    await api.spawnDemoStudent();
    showToast('正在本机启动模拟学生端…');
  });

  // Wall selection & filter controls
  $('btnSelectAll').addEventListener('click', () => {
    if (!state) return;
    for (const s of state.students as StudentItem[]) {
      if (s.online) selectedIds.add(s.studentId);
    }
    renderWall();
  });

  $('btnClearSel').addEventListener('click', () => {
    selectedIds.clear();
    renderWall();
  });

  $('btnLockSelected').addEventListener('click', async () => {
    if (!selectedIds.size) return;
    const msg = $<HTMLInputElement>('lockMsgInput').value.trim();
    await api.setLock(true, msg, Array.from(selectedIds));
    showToast(`已锁定选中的 ${selectedIds.size} 台学生机`);
  });

  $('btnUnlockSelected').addEventListener('click', async () => {
    if (!selectedIds.size) return;
    await api.setLock(false, '', Array.from(selectedIds));
    showToast(`已解锁选中的 ${selectedIds.size} 台学生机`);
  });

  $('btnBlockNetSelected').addEventListener('click', async () => {
    if (!selectedIds.size) return;
    await api.setInternetControl({
      blocked: true,
      targetStudentIds: Array.from(selectedIds),
      ...readInternetControlOpts(),
    });
    showToast(`已禁止选中的 ${selectedIds.size} 台学生机访问外网`);
  });

  $('btnAllowNetSelected').addEventListener('click', async () => {
    if (!selectedIds.size) return;
    await api.setInternetControl({
      blocked: false,
      targetStudentIds: Array.from(selectedIds),
      ...readInternetControlOpts(),
    });
    showToast(`已恢复选中的 ${selectedIds.size} 台学生机上网`);
  });

  $('filterSelect').addEventListener('change', () => renderWall());
  $('colsSelect').addEventListener('change', () => {
    const grid = $('studentGrid');
    grid.className = `student-grid ${$<HTMLSelectElement>('colsSelect').value}`;
  });

  // Student drawer
  async function openDrawer(studentId: string) {
    if (focusedStudentId && focusedStudentId !== studentId) {
      await api.setStudentFocus(focusedStudentId, false);
    }
    focusedStudentId = studentId;
    await api.setStudentFocus(studentId, true);
    $('studentDrawer').classList.add('open');
    renderDrawer();
  }

  async function closeDrawer() {
    if (focusedStudentId) {
      await api.setStudentFocus(focusedStudentId, false);
      focusedStudentId = null;
    }
    $('studentDrawer').classList.remove('open');
  }

  $('btnCloseDrawer').addEventListener('click', () => void closeDrawer());

  $('btnDrawerDemo').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    stopLocalCapture();
    if (state?.broadcasting && state?.presenterStudentId === focusedStudentId) {
      await api.stopBroadcast();
      showToast('已停止学生示范广播');
    } else {
      await api.startBroadcast({
        mode: $<HTMLSelectElement>('broadcastModeSelect').value,
        presenterStudentId: focusedStudentId,
      });
      showToast('已开始将该生屏幕广播给全班示范');
    }
  });

  $('btnDrawerLock').addEventListener('click', async () => {
    if (!focusedStudentId || !state) return;
    const stu = (state.students as StudentItem[]).find((s) => s.studentId === focusedStudentId);
    if (!stu) return;
    await api.setLock(!stu.locked, $<HTMLInputElement>('lockMsgInput').value.trim(), [stu.studentId]);
  });

  $('btnDrawerNet').addEventListener('click', async () => {
    if (!focusedStudentId || !state) return;
    const stu = (state.students as StudentItem[]).find((s) => s.studentId === focusedStudentId);
    if (!stu) return;
    const next = !stu.internetBlocked;
    await api.setInternetControl({
      blocked: next,
      targetStudentIds: [stu.studentId],
      ...readInternetControlOpts(),
    });
    showToast(next ? `已禁止 ${stu.name} 访问外网` : `已恢复 ${stu.name} 上网`);
  });

  $('btnDrawerAckHand').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    await api.ackHand(focusedStudentId, '老师已看到你的举手，马上过来协助。');
    showToast('已回应学生举手');
  });

  $('btnDrawerSendFile').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    const items = await api.pickAndDistributeFile(false, [focusedStudentId]);
    if (items?.length) showToast('已向该学生单独发送文件');
  });

  $('btnDrawerRestart').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    if (!window.confirm('确认要远程重启该台学生机吗？（15秒倒计时）')) return;
    await api.sendPowerAction({ action: 'restart', delaySeconds: 15, targetStudentIds: [focusedStudentId] });
    showToast('已向该学生机下发远程重启指令');
  });

  $('btnDrawerShutdown').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    if (!window.confirm('确认要远程关闭该台学生机吗？（15秒倒计时）')) return;
    await api.sendPowerAction({ action: 'shutdown', delaySeconds: 15, targetStudentIds: [focusedStudentId] });
    showToast('已向该学生机下发远程关机指令');
  });

  // Process blacklist & Power / WOL controls
  $('btnApplyPolicy').addEventListener('click', async () => {
    const enabled = $<HTMLInputElement>('chkPolicyEnabled').checked;
    const mode = $<HTMLSelectElement>('selPolicyMode').value;
    const blockedProcesses = $<HTMLTextAreaElement>('txtBlockedProcs')
      .value.split(/[\r\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const blockedWindowKeywords = $<HTMLTextAreaElement>('txtBlockedKeywords')
      .value.split(/[\r\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    await api.updateProcessPolicy({
      enabled,
      mode,
      blockedProcesses,
      blockedWindowKeywords,
    });
    showToast(enabled ? '黑名单管控策略已下发全班' : '已暂停黑名单管控');
  });

  $('btnClearAlerts').addEventListener('click', async () => {
    await api.clearPolicyAlerts();
    showToast('已清空违规告警记录');
  });

  async function triggerBatchPower(action: 'shutdown' | 'restart' | 'cancel_shutdown') {
    const delay = Number($<HTMLInputElement>('inpPowerDelay').value) || 15;
    const targets = selectedIds.size > 0 ? Array.from(selectedIds) : undefined;
    const scopeLabel = targets ? `选中的 ${targets.length} 台学生机` : '全班所有在线学生机';
    if (action !== 'cancel_shutdown') {
      const actionLabel = action === 'restart' ? '重启' : '关机';
      if (!window.confirm(`确认向【${scopeLabel}】下发远程${actionLabel}指令（${delay}秒后执行）？`)) {
        return;
      }
    }
    const count = await api.sendPowerAction({
      action,
      delaySeconds: delay,
      targetStudentIds: targets,
    });
    showToast(`已向 ${count} 台在线学生机发送指令`);
  }

  $('btnPowerShutdown').addEventListener('click', () => void triggerBatchPower('shutdown'));
  $('btnPowerRestart').addEventListener('click', () => void triggerBatchPower('restart'));
  $('btnPowerCancel').addEventListener('click', () => void triggerBatchPower('cancel_shutdown'));

  $('btnAddMac').addEventListener('click', async () => {
    const seatNo = $<HTMLInputElement>('inpMacSeat').value.trim();
    const name = $<HTMLInputElement>('inpMacName').value.trim();
    const macAddress = $<HTMLInputElement>('inpMacAddr').value.trim();
    if (!macAddress) {
      showToast('请输入 MAC 地址');
      return;
    }
    try {
      await api.registerMachineManual({ seatNo: seatNo || '00', name, macAddress });
      $<HTMLInputElement>('inpMacSeat').value = '';
      $<HTMLInputElement>('inpMacName').value = '';
      $<HTMLInputElement>('inpMacAddr').value = '';
      showToast('已登记学生机 MAC 地址');
    } catch (err: any) {
      showToast(err?.message || 'MAC 地址格式无效');
    }
  });

  $('btnWakeAll').addEventListener('click', async () => {
    if (!state?.savedMachines?.length) {
      showToast('设备库中还没有已登记的 MAC 地址');
      return;
    }
    const res = await api.wakeMachines();
    showToast(`已向 ${res.sent.length} 台机器发送 WOL 局域网开机唤醒包`);
  });

  $('btnDrawerSendMsg').addEventListener('click', async () => {
    if (!focusedStudentId) return;
    const input = $<HTMLInputElement>('drawerMsgInput');
    const text = input.value.trim();
    if (!text) return;
    await api.sendChat(text, { targetStudentId: focusedStudentId, urgent: true });
    input.value = '';
    showToast('已发送私信');
  });

  // Files & Submissions
  $('btnDistributeFile').addEventListener('click', async () => {
    const autoOpen = $<HTMLInputElement>('chkAutoOpen').checked;
    const items = await api.pickAndDistributeFile(autoOpen);
    if (items?.length) showToast(`已下发 ${items.length} 个文件`);
  });

  $('btnOpenSubmissions').addEventListener('click', () => {
    if (state?.address?.submissionsDir) {
      void api.openPath(state.address.submissionsDir);
    }
  });

  $('btnPickSubmissionsDir').addEventListener('click', async () => {
    const dir = await api.pickSubmissionsDir();
    if (dir) showToast(`作业归档目录已更改为：${dir}`);
  });

  // Quiz
  $('quizType').addEventListener('change', () => {
    const t = $<HTMLSelectElement>('quizType').value;
    $('quizOptionsWrap').style.display = t === 'boolean' ? 'none' : 'flex';
    if (t === 'boolean') {
      $<HTMLInputElement>('quizCorrect').value = 'T';
    }
  });

  $('btnStartQuiz').addEventListener('click', async () => {
    const q = $<HTMLTextAreaElement>('quizQuestion').value.trim();
    if (!q) {
      showToast('请输入题目内容');
      return;
    }
    const type = $<HTMLSelectElement>('quizType').value as 'single' | 'multiple' | 'boolean';
    const options =
      type === 'boolean'
        ? [
            { key: 'T', text: '正确' },
            { key: 'F', text: '错误' },
          ]
        : [
            { key: 'A', text: $<HTMLInputElement>('optA').value.trim() || '选项 A' },
            { key: 'B', text: $<HTMLInputElement>('optB').value.trim() || '选项 B' },
            { key: 'C', text: $<HTMLInputElement>('optC').value.trim() },
            { key: 'D', text: $<HTMLInputElement>('optD').value.trim() },
          ].filter((o) => o.text);

    const correctRaw = $<HTMLInputElement>('quizCorrect').value.trim().toUpperCase();
    const correctKeys = correctRaw
      ? correctRaw
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    await api.startQuiz({ question: q, type, options, correctKeys });
    showToast('已向全班发布随堂快测');
  });

  $('btnStopQuiz').addEventListener('click', async () => {
    await api.stopQuiz();
    showToast('已结束随堂快测');
  });

  // Chat & URL push
  async function sendClassChat() {
    const input = $<HTMLInputElement>('chatInput');
    const text = input.value.trim();
    if (!text) return;
    await api.sendChat(text, { urgent: $<HTMLInputElement>('chkUrgent').checked });
    input.value = '';
  }

  $('btnSendChat').addEventListener('click', () => void sendClassChat());
  $('chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void sendClassChat();
  });

  $('btnPushUrl').addEventListener('click', async () => {
    const url = $<HTMLInputElement>('pushUrlInput').value.trim();
    const title = $<HTMLInputElement>('pushUrlTitle').value.trim();
    const ok = await api.pushUrl(url, title);
    if (!ok) {
      showToast('请输入合法的 http:// 或 https:// 网址');
    } else {
      showToast('已推送链接至全班学生浏览器');
    }
  });

  $('btnLockWithMsg').addEventListener('click', async () => {
    await api.setLock(true, $<HTMLInputElement>('lockMsgInput').value.trim());
    showToast('已开启全员黑屏肃静');
  });

  $('btnUnlockAll').addEventListener('click', async () => {
    await api.setLock(false);
    showToast('已解除全员肃静');
  });

  // License Modal & Pro features
  function openLicenseModal() {
    $('licErrorText').textContent = '';
    $('licenseModal').classList.add('open');
  }

  $('btnLicenseModal').addEventListener('click', openLicenseModal);
  $('btnCloseLicenseModal').addEventListener('click', () => $('licenseModal').classList.remove('open'));
  $('licenseModal').addEventListener('click', (e) => {
    if (e.target === $('licenseModal')) $('licenseModal').classList.remove('open');
  });

  $('btnCopyMachineCode').addEventListener('click', () => {
    const code = $('licMachineCode').textContent || '';
    navigator.clipboard?.writeText(code).catch(() => {});
    showToast(`已复制教师机机器码：${code}`);
  });

  $('btnActivateLicense').addEventListener('click', async () => {
    const code = $<HTMLTextAreaElement>('txtLicenseCode').value.trim();
    if (!code) {
      $('licErrorText').textContent = '请粘贴授权码';
      return;
    }
    const res = await api.activateLicense(code);
    if (res?.active) {
      $('licErrorText').textContent = '';
      $<HTMLTextAreaElement>('txtLicenseCode').value = '';
      showToast(`专业版激活成功：${res.holder}`);
      $('licenseModal').classList.remove('open');
    } else {
      $('licErrorText').textContent = res?.reason || '授权码无效';
    }
  });

  $('btnDeactivateLicense').addEventListener('click', async () => {
    if (!window.confirm('确认清除本机专业版授权并切回开源免费版？')) return;
    await api.deactivateLicense();
    showToast('已清除本机专业版授权');
  });

  $('btnImportRoster').addEventListener('click', async () => {
    const raw = $<HTMLTextAreaElement>('txtRosterInput').value.trim();
    const res = await api.importRosterText(raw);
    if (!res.ok) {
      showToast(res.error || '需要专业版授权');
      openLicenseModal();
      return;
    }
    showToast(`已导入花名册共 ${res.count} 人`);
  });

  $('btnRemindMissing').addEventListener('click', async () => {
    const res = await api.remindMissingHomework();
    if (!res.ok) {
      showToast(res.error || '需要专业版授权');
      openLicenseModal();
      return;
    }
    showToast(res.sentCount > 0 ? `已向 ${res.sentCount} 名未交作业同学弹窗催交` : '目前没有需要催交的在线同学');
  });

  // Settings & Batch Deployment & Report Export
  $('btnExportReport').addEventListener('click', async () => {
    const saved = await api.exportReportCsv();
    if (saved) {
      showToast('已导出课堂考勤与成绩表');
      void api.openPath(saved);
    }
  });

  $('btnCopyDownloadUrl').addEventListener('click', () => {
    const u = $<HTMLInputElement>('deployDownloadUrl').value;
    if (!u) return;
    navigator.clipboard?.writeText(u).catch(() => {});
    showToast(`已复制局域网下载页地址：${u}`);
  });

  $('btnPickInstaller').addEventListener('click', async () => {
    const picked = await api.pickClientInstaller();
    if (picked) showToast('已设置供学生机下载的安装包');
  });

  $('btnExportDeployBat').addEventListener('click', async () => {
    const saved = await api.exportDeployScript();
    if (saved) showToast(`已导出部署脚本：${saved}`);
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    await api.updateSettings({
      roomName: $<HTMLInputElement>('setRoomName').value.trim(),
      teacherName: $<HTMLInputElement>('setTeacherName').value.trim(),
      unlockPasscode: $<HTMLInputElement>('setUnlockPass').value.trim(),
      brandLabel: $<HTMLInputElement>('setBrandLabel').value.trim(),
      thumbIntervalMs: Number($<HTMLSelectElement>('setThumbInterval').value),
    });
    showToast('机房课堂设置已保存');
  });

  // Renderers
  function renderAll() {
    if (!state) return;
    const addrText = `${state.address.primaryIp}:${state.address.port}`;
    $('hdrRoomName').textContent = state.brandLabel
      ? `${state.brandLabel} · ${state.address.roomName}`
      : state.address.roomName;
    $('hdrAddress').textContent = addrText;
    $('emptyAddr').textContent = addrText;

    const students = state.students as StudentItem[];
    const onlineCount = students.filter((s) => s.online).length;
    const handCount = students.filter((s) => s.online && s.handRaised).length;

    $('hdrOnline').textContent = `在线 ${onlineCount} 台`;
    $('navOnlineCount').textContent = String(onlineCount);
    $('navSubCount').textContent = String(state.submissions.length);

    const handBadge = $('hdrHands');
    handBadge.style.display = handCount > 0 ? 'inline-flex' : 'none';
    handBadge.textContent = `举手 ${handCount} 人`;

    const bBadge = $('hdrBroadcastBadge');
    bBadge.style.display = state.broadcasting ? 'inline-flex' : 'none';
    $('navBroadcastDot').style.display = state.broadcasting ? 'inline-block' : 'none';

    const quickB = $('btnQuickBroadcast');
    quickB.textContent = state.broadcasting ? '停止屏幕广播' : '开始屏幕广播';
    quickB.className = state.broadcasting ? 'btn-danger' : 'btn-primary';

    $('btnStudioStart').style.display = state.broadcasting ? 'none' : 'inline-flex';
    $('btnStudioStop').style.display = state.broadcasting ? 'inline-flex' : 'none';
    $('studioStatusTag').textContent = state.broadcasting
      ? `广播中 · ${state.broadcastSourceLabel}`
      : '未广播';
    $('studioStatusTag').className = state.broadcasting ? 'badge badge-red' : 'badge badge-muted';

    const quickLock = $('btnQuickLock');
    quickLock.textContent = state.globalLocked ? '解除全员肃静' : '全员黑屏肃静';
    quickLock.className = state.globalLocked ? 'btn-success' : 'btn-danger';

    const quickNet = $('btnQuickNetBlock');
    quickNet.textContent = state.globalInternetBlocked ? '恢复全员上网' : '全员禁止上网';
    quickNet.className = state.globalInternetBlocked ? 'btn-success' : 'btn-amber';

    const netBadge = $('netControlBadge');
    netBadge.textContent = state.globalInternetBlocked ? '全员已禁外网' : '正常上网';
    netBadge.className = state.globalInternetBlocked ? 'badge badge-red' : 'badge badge-green';

    // Sync settings inputs only if not focused
    const setRoom = $<HTMLInputElement>('setRoomName');
    if (document.activeElement !== setRoom) setRoom.value = state.address.roomName;
    const setTeacher = $<HTMLInputElement>('setTeacherName');
    if (document.activeElement !== setTeacher) setTeacher.value = state.address.teacherName;
    const setPass = $<HTMLInputElement>('setUnlockPass');
    if (document.activeElement !== setPass) setPass.value = state.address.unlockPasscode;
    const setInt = $<HTMLSelectElement>('setThumbInterval');
    if (document.activeElement !== setInt) setInt.value = String(state.thumbIntervalMs);
    const setBrand = $<HTMLInputElement>('setBrandLabel');
    if (document.activeElement !== setBrand) setBrand.value = state.brandLabel || '';
    setBrand.disabled = !state.license?.active;

    if (state.license) {
      const lic = state.license;
      $('licMachineCode').textContent = lic.machineCode || '----';
      $('sidebarLicenseText').textContent = lic.active
        ? `${lic.tier === 'school' ? '校级版' : '专业版'} · 已激活`
        : '开源免费版（点此激活）';
      $('sidebarLicenseBadge').textContent = lic.active ? '已激活' : 'PRO';
      $('licModalStatusBadge').textContent = lic.active
        ? `${lic.tier === 'school' ? '校级版' : '专业版'} 已激活`
        : lic.expired
          ? '授权已到期'
          : '开源免费版';
      $('licModalStatusBadge').className = lic.active
        ? 'badge badge-green'
        : lic.expired
          ? 'badge badge-red'
          : 'badge badge-muted';
      $('licHolderRow').style.display = lic.active ? 'flex' : 'none';
      $('licHolderInfo').textContent = `${lic.holder} · ${lic.expiresAt || '永久有效'}`;
      $('btnDeactivateLicense').style.display = lic.active ? 'inline-flex' : 'none';
    }

    if (state.rosterAudit) {
      const ra = state.rosterAudit;
      if (ra.total === 0) {
        $('rosterSummaryText').textContent = '未导入花名册';
      } else {
        const missingOnline = ra.missingHomeworkList.filter((m: any) => m.online).length;
        $('rosterSummaryText').textContent = `花名册 ${ra.total} 人 · 实到 ${ra.presentCount} 人 · 缺勤 ${ra.absentList.length} 人 · 在线未交作业 ${missingOnline} 人`;
      }
    }

    $<HTMLInputElement>('deployDownloadUrl').value = state.address.downloadPageUrl || '';
    $('deployInstallerPath').textContent = state.address.hasClientInstaller
      ? state.address.clientInstallerPath
      : '未检测到，请点击下方按钮选择 ClassDeck-Portable-Win64.exe';

    renderWall();
    renderDrawer();
    renderFiles();
    renderQuiz();
    renderExam();
    renderChat();
    renderControlAndPower();
  }

  function renderExamCountdown() {
    const exam = state?.activeExam;
    const badge = $('examTimerBadge');
    if (!exam || !exam.active) {
      badge.textContent = '未开考';
      badge.className = 'badge badge-muted mono';
      return;
    }
    const leftSec = Math.max(0, Math.floor((exam.endsAt - Date.now()) / 1000));
    const mm = String(Math.floor(leftSec / 60)).padStart(2, '0');
    const ss = String(leftSec % 60).padStart(2, '0');
    badge.textContent = leftSec > 0 ? `剩余 ${mm}:${ss}` : '时间到 · 已触发收卷';
    badge.className = leftSec <= 180 ? 'badge badge-red mono' : 'badge badge-amber mono';
  }

  function renderExam() {
    if (!state) return;
    const exam = state.activeExam;
    const active = Boolean(exam?.active);
    $('navExamDot').style.display = active ? 'inline-block' : 'none';
    $('btnStartExam').style.display = active ? 'none' : 'inline-flex';
    $('btnCollectExamNow').style.display = active ? 'inline-flex' : 'none';
    $('btnStopExam').style.display = active ? 'inline-flex' : 'none';
    renderExamCountdown();

    const list = state.examStatuses || [];
    const collectedCount = list.filter((x: any) => x.status === 'collected').length;
    $('examCollectSummary').textContent = `${collectedCount} / ${list.length} 已收卷`;
    $('examStatusEmpty').style.display = list.length === 0 ? 'block' : 'none';

    const statusBadge = (s: string) => {
      if (s === 'collected') return '<span class="badge badge-green">已收卷</span>';
      if (s === 'collecting') return '<span class="badge badge-blue">收卷中…</span>';
      if (s === 'empty') return '<span class="badge badge-amber">目录为空</span>';
      if (s === 'error') return '<span class="badge badge-red">异常</span>';
      return '<span class="badge badge-muted">作答中</span>';
    };

    $('examStatusTbody').innerHTML = list
      .map(
        (x: any) => `
      <tr>
        <td><span class="mono">${escapeHtml(x.seatNo)}</span> ${escapeHtml(x.studentName)}</td>
        <td>${statusBadge(x.status)}</td>
        <td class="mono" style="font-size:12px">${x.fileCount > 0 ? escapeHtml(x.files.join(', ')) : '-'}</td>
      </tr>
    `,
      )
      .join('');
  }

  function renderWall() {
    if (!state) return;
    const filter = $<HTMLSelectElement>('filterSelect').value;
    let students = state.students as StudentItem[];
    if (filter === 'online') students = students.filter((s) => s.online);
    if (filter === 'hand') students = students.filter((s) => s.online && s.handRaised);
    if (filter === 'submitted') students = students.filter((s) => s.submissionCount > 0);

    $('selStatus').textContent = selectedIds.size
      ? `已选中 ${selectedIds.size} 台`
      : '未选中学生';
    $<HTMLButtonElement>('btnLockSelected').disabled = selectedIds.size === 0;
    $<HTMLButtonElement>('btnUnlockSelected').disabled = selectedIds.size === 0;
    $<HTMLButtonElement>('btnBlockNetSelected').disabled = selectedIds.size === 0;
    $<HTMLButtonElement>('btnAllowNetSelected').disabled = selectedIds.size === 0;

    const grid = $('studentGrid');
    $('wallEmpty').style.display = students.length === 0 ? 'block' : 'none';
    grid.innerHTML = '';

    for (const s of students) {
      const card = document.createElement('div');
      card.className = `stu-card${selectedIds.has(s.studentId) ? ' selected' : ''}${s.handRaised ? ' hand-raised' : ''}${!s.online ? ' offline' : ''}`;
      card.dataset.studentId = s.studentId;

      const thumbUrl = thumbs.get(s.studentId);
      const tags: string[] = [];
      if (s.locked) tags.push('<span class="badge badge-red">已肃静</span>');
      if (s.internetBlocked) tags.push('<span class="badge badge-red">已断网</span>');
      if (s.handRaised) tags.push('<span class="badge badge-amber">举手</span>');
      if ((s.alertCount || 0) > 0) tags.push(`<span class="badge badge-red">违规×${s.alertCount}</span>`);
      if (state.presenterStudentId === s.studentId && state.broadcasting) {
        tags.push('<span class="badge badge-blue">示范中</span>');
      }

      card.innerHTML = `
        <div class="stu-screen">
          ${
            thumbUrl
              ? `<img src="${thumbUrl}" data-thumb-id="${s.studentId}" alt="" />`
              : `<div class="stu-screen-placeholder">${s.online ? '正在获取学生桌面画面…' : '已离线'}</div>`
          }
          <div class="stu-overlay-tags">
            <input type="checkbox" class="stu-check" ${selectedIds.has(s.studentId) ? 'checked' : ''} />
            <div style="display:flex;gap:4px">${tags.join('')}</div>
          </div>
        </div>
        <div class="stu-foot">
          <div class="stu-title">
            <span class="dot ${s.online ? 'dot-green' : 'dot-gray'}"></span>
            <span class="stu-seat mono">${escapeHtml(s.seatNo)}</span>
            <span class="stu-name">${escapeHtml(s.name)}</span>
          </div>
          <span style="font-size:11.5px;color:var(--text-muted)" class="mono">
            ${s.submissionCount > 0 ? `作业:${s.submissionCount}` : escapeHtml(s.ip)}
          </span>
        </div>
      `;

      const cb = card.querySelector<HTMLInputElement>('.stu-check')!;
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        if (cb.checked) selectedIds.add(s.studentId);
        else selectedIds.delete(s.studentId);
        renderWall();
      });

      card.addEventListener('click', () => void openDrawer(s.studentId));
      grid.appendChild(card);
    }
  }

  function renderDrawer() {
    if (!focusedStudentId || !state) return;
    const stu = (state.students as StudentItem[]).find((s) => s.studentId === focusedStudentId);
    if (!stu) return;

    $('drawerTitle').textContent = `${stu.seatNo}号 ${stu.name}`;
    const thumb = thumbs.get(stu.studentId);
    const img = $<HTMLImageElement>('drawerImg');
    if (thumb) {
      img.src = thumb;
      img.style.display = 'block';
      $('drawerPlaceholder').style.display = 'none';
    } else {
      img.style.display = 'none';
      $('drawerPlaceholder').style.display = 'block';
    }

    $('drawerMeta').innerHTML = `
      <span class="kv-label">状态</span><span>${stu.online ? '在线' : '离线'}${stu.locked ? ' · 已锁屏' : ''}${stu.internetBlocked ? ` · 已断外网(${stu.internetBlockMethod === 'firewall' ? '防火墙' : stu.internetBlockMethod === 'proxy' ? '代理' : '已下发'})` : ''}</span>
      <span class="kv-label">班级</span><span>${escapeHtml(stu.className)}</span>
      <span class="kv-label">主机 / IP</span><span class="mono">${escapeHtml(stu.hostname)} (${escapeHtml(stu.ip)})</span>
      ${stu.macAddress ? `<span class="kv-label">MAC 地址</span><span class="mono">${escapeHtml(stu.macAddress)}</span>` : ''}
      <span class="kv-label">已交作业</span><span class="mono">${stu.submissionCount} 份</span>
      ${stu.lastAlertText ? `<span class="kv-label">最近告警</span><span style="color:var(--status-red)">${escapeHtml(stu.lastAlertText)}</span>` : ''}
      ${stu.handRaised ? `<span class="kv-label">举手说明</span><span style="color:var(--status-amber)">${escapeHtml(stu.handNote || '请求老师协助')}</span>` : ''}
    `;

    $('btnDrawerLock').textContent = stu.locked ? '解除单独锁屏' : '单独锁屏';
    $('btnDrawerNet').textContent = stu.internetBlocked ? '恢复该生上网' : '单独禁止上网';
    $('btnDrawerDemo').textContent =
      state.broadcasting && state.presenterStudentId === stu.studentId
        ? '停止示范广播'
        : '全班示范该生屏幕';
  }

  function renderFiles() {
    if (!state) return;
    $('submissionsDirText').textContent = state.address.submissionsDir;

    const matBody = $('materialsTbody');
    const materials = state.materials || [];
    $('materialsEmpty').style.display = materials.length === 0 ? 'block' : 'none';
    matBody.innerHTML = '';

    const onlineStudents = (state.students as StudentItem[]).filter((s) => s.online);
    for (const m of materials) {
      let savedCount = 0;
      for (const s of state.students as StudentItem[]) {
        if (s.fileStatuses?.[m.transferId]?.status === 'saved') savedCount += 1;
      }
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><strong>${escapeHtml(m.fileName)}</strong></td>
        <td class="mono">${formatBytes(m.size)}</td>
        <td class="mono">${savedCount} / ${Math.max(onlineStudents.length, savedCount)}</td>
        <td class="mono">${formatTime(m.createdAt)}</td>
      `;
      matBody.appendChild(tr);
    }

    const subBody = $('submissionsTbody');
    const subs = state.submissions || [];
    $('submissionsEmpty').style.display = subs.length === 0 ? 'block' : 'none';
    subBody.innerHTML = '';

    for (const sub of subs) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="mono">${escapeHtml(sub.seatNo)}</span> ${escapeHtml(sub.studentName)}</td>
        <td class="mono" style="word-break:break-all">${escapeHtml(sub.savedName)}</td>
        <td class="mono">${formatBytes(sub.size)}</td>
        <td><button class="btn-sm" data-open-sub="${escapeHtml(sub.savedPath)}">打开</button></td>
      `;
      tr.querySelector('button')?.addEventListener('click', () => {
        void api.openPath(sub.savedPath);
      });
      subBody.appendChild(tr);
    }
  }

  function renderQuiz() {
    if (!state) return;
    const summary = state.activeQuizSummary;
    const stopBtn = $('btnStopQuiz');
    const badge = $('quizStatBadge');
    const body = $('quizResultBody');

    if (!summary) {
      stopBtn.style.display = 'none';
      badge.textContent = '暂无测验';
      $('navQuizCount').textContent = '0';
      return;
    }

    stopBtn.style.display = summary.quiz.active ? 'inline-flex' : 'none';
    $('navQuizCount').textContent = String(summary.totalResponses);
    const hasKey = Array.isArray(summary.quiz.correctKeys) && summary.quiz.correctKeys.length > 0;
    const rate =
      hasKey && summary.totalResponses > 0
        ? ` · 正确率 ${Math.round((summary.correctCount / summary.totalResponses) * 100)}%`
        : '';
    badge.textContent = `${summary.quiz.active ? '答题中' : '已结束'} · ${summary.totalResponses} 人作答${rate}`;

    const correctSet = new Set(summary.quiz.correctKeys || []);
    const barsHtml = summary.quiz.options
      .map((opt: any) => {
        const count = summary.optionCounts[opt.key] || 0;
        const pct = summary.totalResponses > 0 ? Math.round((count / summary.totalResponses) * 100) : 0;
        const isCorrect = correctSet.has(opt.key);
        return `
          <div class="bar-row">
            <span class="mono" style="width:26px;font-weight:700">${escapeHtml(opt.key)}</span>
            <span style="width:130px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(opt.text)}</span>
            <div class="bar-track"><div class="bar-fill${isCorrect ? ' correct' : ''}" style="width:${pct}%"></div></div>
            <span class="mono" style="width:66px;text-align:right">${count}人 (${pct}%)</span>
          </div>
        `;
      })
      .join('');

    const rowsHtml = summary.responses
      .map(
        (r: any) => `
      <tr>
        <td><span class="mono">${escapeHtml(r.seatNo)}</span> ${escapeHtml(r.studentName)}</td>
        <td class="mono">${escapeHtml(r.answers.join(', '))}</td>
        <td>${r.isCorrect === null ? '-' : r.isCorrect ? '<span class="badge badge-green">正确</span>' : '<span class="badge badge-red">错误</span>'}</td>
      </tr>
    `,
      )
      .join('');

    body.innerHTML = `
      <div style="font-weight:600;font-size:14px">${escapeHtml(summary.quiz.question)}</div>
      <div style="display:flex;flex-direction:column;gap:8px">${barsHtml}</div>
      <table class="data-table">
        <thead><tr><th>学生</th><th>提交选项</th><th>判定</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
  }

  function renderChat() {
    if (!state) return;
    const list = $('chatLogList');
    const logs = state.chatLogs || [];
    list.innerHTML = logs
      .map((entry: any) => {
        if (entry.fromRole === 'system') {
          return `<div class="log-item system"><span class="mono">${formatTime(entry.ts)}</span> · ${escapeHtml(entry.text)}</div>`;
        }
        return `
          <div class="log-item${entry.urgent ? ' urgent' : ''}">
            <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--text-muted);margin-bottom:2px">
              <strong>${escapeHtml(entry.fromName)}${entry.targetStudentId ? '（私信）' : ''}</strong>
              <span class="mono">${formatTime(entry.ts)}</span>
            </div>
            <div>${escapeHtml(entry.text)}</div>
          </div>
        `;
      })
      .join('');
    list.scrollTop = list.scrollHeight;
  }

  function renderControlAndPower() {
    if (!state) return;
    const policy = state.processPolicy;
    const alerts = state.policyAlerts || [];
    const machines = state.savedMachines || [];

    const navAlert = $('navAlertCount');
    navAlert.style.display = alerts.length > 0 ? 'inline-block' : 'none';
    navAlert.textContent = String(alerts.length);

    if (policy) {
      const badge = $('policyStateBadge');
      badge.textContent = policy.enabled
        ? policy.mode === 'kill'
          ? '强管控运行中'
          : '警告巡检中'
        : '未启用';
      badge.className = policy.enabled ? 'badge badge-red' : 'badge badge-muted';

      const chk = $<HTMLInputElement>('chkPolicyEnabled');
      if (document.activeElement !== chk) chk.checked = Boolean(policy.enabled);
      const sel = $<HTMLSelectElement>('selPolicyMode');
      if (document.activeElement !== sel) sel.value = policy.mode;
      const procs = $<HTMLTextAreaElement>('txtBlockedProcs');
      if (document.activeElement !== procs) procs.value = (policy.blockedProcesses || []).join('\n');
      const kws = $<HTMLTextAreaElement>('txtBlockedKeywords');
      if (document.activeElement !== kws) kws.value = (policy.blockedWindowKeywords || []).join('\n');
    }

    $('powerTargetHint').textContent =
      selectedIds.size > 0
        ? `作用范围：监控墙已选中的 ${selectedIds.size} 台学生机`
        : '作用范围：全班在线学生机';

    const alertsBody = $('policyAlertsTbody');
    $('policyAlertsEmpty').style.display = alerts.length === 0 ? 'block' : 'none';
    alertsBody.innerHTML = alerts
      .slice(0, 30)
      .map(
        (a: any) => `
      <tr>
        <td class="mono">${formatTime(a.ts)}</td>
        <td><span class="mono">${escapeHtml(a.seatNo)}</span> ${escapeHtml(a.studentName)}</td>
        <td>${escapeHtml([a.matchedProcess, a.matchedWindow].filter(Boolean).join(' / '))}</td>
        <td>${a.actionTaken === 'killed' ? '<span class="badge badge-red">已结束</span>' : '<span class="badge badge-amber">已警告</span>'}</td>
      </tr>
    `,
      )
      .join('');

    const wolBody = $('wolMachinesTbody');
    $('wolMachinesEmpty').style.display = machines.length === 0 ? 'block' : 'none';
    wolBody.innerHTML = '';
    for (const m of machines) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="mono">${escapeHtml(m.seatNo)}</span> ${escapeHtml(m.name)} <span style="color:var(--text-muted);font-size:11px">(${escapeHtml(m.hostname)})</span></td>
        <td class="mono">${escapeHtml(m.macAddress)}</td>
        <td style="display:flex;gap:4px">
          <button class="btn-success btn-sm" data-wol="1">唤醒</button>
          <button class="btn-ghost btn-sm" data-del="1">删</button>
        </td>
      `;
      tr.querySelector('[data-wol]')?.addEventListener('click', async () => {
        await api.wakeMachines([m.macAddress]);
        showToast(`已向 ${m.seatNo}号 (${m.macAddress}) 发送开机包`);
      });
      tr.querySelector('[data-del]')?.addEventListener('click', async () => {
        await api.removeSavedMachine(m.macAddress);
      });
      wolBody.appendChild(tr);
    }
  }

  // Subscribe to IPC updates
  api.onState((next: any) => {
    state = next;
    renderAll();
  });

  api.onStudentThumb((data: { studentId: string; dataUrl: string }) => {
    thumbs.set(data.studentId, data.dataUrl);
    const imgEl = document.querySelector<HTMLImageElement>(`img[data-thumb-id="${data.studentId}"]`);
    if (imgEl) {
      imgEl.src = data.dataUrl;
    } else {
      renderWall();
    }
    if (focusedStudentId === data.studentId) {
      const dImg = $<HTMLImageElement>('drawerImg');
      dImg.src = data.dataUrl;
      dImg.style.display = 'block';
      $('drawerPlaceholder').style.display = 'none';
    }
  });

  api.getState().then((init: any) => {
    state = init;
    renderAll();
  });
})();
