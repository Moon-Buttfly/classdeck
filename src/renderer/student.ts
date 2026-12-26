(() => {
  const api = (window as any).classdeck.student;

  let state: any = null;
  let thumbStream: MediaStream | null = null;
  let thumbTimer: number | null = null;
  let currentIntervalMs = 0;
  let toastTimer: number | null = null;

  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

  function showToast(text: string) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => el.classList.remove('show'), 2500);
  }

  function escapeHtml(s: string): string {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(ts: number): string {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  // Tabs
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const target = btn.dataset.tab;
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      $(`tab-${target}`).classList.add('active');
    });
  });

  // Compact mode toggle
  $('btnCompact').addEventListener('click', async () => {
    document.body.classList.add('compact');
    await api.setCompactMode(true);
  });

  $('btnExpand').addEventListener('click', async () => {
    document.body.classList.remove('compact');
    await api.setCompactMode(false);
  });

  // Profile
  $('btnSaveProfile').addEventListener('click', async () => {
    await api.updateProfile({
      className: $<HTMLInputElement>('inpClass').value.trim(),
      seatNo: $<HTMLInputElement>('inpSeat').value.trim(),
      name: $<HTMLInputElement>('inpName').value.trim(),
    });
    showToast('签到信息已更新');
  });

  // Connect & Disconnect
  $('btnManualConnect').addEventListener('click', async () => {
    const host = $<HTMLInputElement>('inpHost').value.trim();
    const port = Number($<HTMLInputElement>('inpPort').value) || 29100;
    if (!host) {
      showToast('请输入教师机 IP 地址');
      return;
    }
    await api.updateProfile({
      className: $<HTMLInputElement>('inpClass').value.trim(),
      seatNo: $<HTMLInputElement>('inpSeat').value.trim(),
      name: $<HTMLInputElement>('inpName').value.trim(),
    });
    await api.connect(host, port);
    showToast(`正在连接 ${host}:${port}…`);
  });

  $('btnDisconnect').addEventListener('click', () => void api.disconnect());

  // Raise Hand
  async function toggleHand() {
    if (!state?.connected) return;
    const next = !state.handRaised;
    const note = $<HTMLInputElement>('handNoteInput').value.trim();
    await api.setHandRaised(next, note);
    showToast(next ? '已举手，等待老师回应' : '已取消举手');
  }

  $('btnRaiseHand').addEventListener('click', () => void toggleHand());
  $('btnCmpHand').addEventListener('click', () => void toggleHand());

  // Homework upload & drag-drop
  const dz = $('homeworkDropzone');
  dz.addEventListener('click', async () => {
    if (!state?.connected) {
      showToast('请先连接到教室后再提交作业');
      return;
    }
    try {
      const res = await api.pickAndUploadHomework();
      if (res?.savedName) {
        showToast(`提交成功：${res.savedName}`);
      }
    } catch (err: any) {
      showToast(`提交失败：${err?.message || err}`);
    }
  });

  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (!state?.connected) {
      showToast('请先连接到教室后再提交作业');
      return;
    }
    const file = e.dataTransfer?.files?.[0] as any;
    const filePath = file?.path;
    if (!filePath) {
      showToast('请点击上方区域选择本地文件');
      return;
    }
    try {
      const res = await api.uploadHomeworkByPath(filePath);
      if (res?.savedName) showToast(`提交成功：${res.savedName}`);
    } catch (err: any) {
      showToast(`提交失败：${err?.message || err}`);
    }
  });

  // Materials & Exam quick buttons
  $('btnOpenDownloadDir').addEventListener('click', () => {
    if (state?.downloadDir) void api.openPath(state.downloadDir);
  });

  $('btnOpenExamDir').addEventListener('click', () => {
    if (state?.examDirPath) void api.openPath(state.examDirPath);
  });

  $('btnExamSubmitNow').addEventListener('click', async () => {
    const res = await api.manualCollectExamNow();
    if (res?.status === 'collected') {
      showToast(`已成功交卷：${res.uploaded.length} 份文件`);
    } else if (res?.status === 'empty') {
      showToast('考试文件夹内暂无答卷文件，请先保存文件进去');
    } else {
      showToast('交卷失败，请检查与教师机的连接');
    }
  });

  window.setInterval(() => {
    const exam = state?.activeExam;
    if (!exam?.active) return;
    const left = Math.max(0, Math.floor((exam.endsAt - Date.now()) / 1000));
    const mm = String(Math.floor(left / 60)).padStart(2, '0');
    const ss = String(left % 60).padStart(2, '0');
    $('examBannerClock').textContent = `剩余 ${mm}:${ss}`;
  }, 1000);

  // Chat
  async function sendChat() {
    const input = $<HTMLInputElement>('stuChatInput');
    const text = input.value.trim();
    if (!text) return;
    await api.sendChat(text);
    input.value = '';
  }
  $('btnStuSendChat').addEventListener('click', () => void sendChat());
  $('stuChatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void sendChat();
  });

  // Auto launch
  api.getAutoLaunch().then((enabled: boolean) => {
    $<HTMLInputElement>('chkAutoLaunch').checked = Boolean(enabled);
  });
  $('chkAutoLaunch').addEventListener('change', async () => {
    const checked = $<HTMLInputElement>('chkAutoLaunch').checked;
    await api.setAutoLaunch(checked);
    showToast(checked ? '已开启 Win10 开机自启' : '已关闭开机自启');
  });

  // Background screen thumbnail uploader for teacher's monitor wall
  async function ensureThumbCapture(intervalMs: number, maxWidth: number, quality: number) {
    if (!state?.connected) {
      stopThumbCapture();
      return;
    }
    if (!thumbStream) {
      try {
        const sourceId = await api.getPrimaryScreenSourceId();
        if (!sourceId) return;
        thumbStream = await (navigator.mediaDevices as any).getUserMedia({
          audio: false,
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: sourceId,
              maxWidth: 1280,
              maxHeight: 800,
              maxFrameRate: 10,
            },
          },
        });
        const video = $<HTMLVideoElement>('thumbVideo');
        video.srcObject = thumbStream;
        await video.play();
      } catch {
        return;
      }
    }

    if (thumbTimer && currentIntervalMs === intervalMs) return;
    if (thumbTimer) window.clearInterval(thumbTimer);
    currentIntervalMs = intervalMs;

    const video = $<HTMLVideoElement>('thumbVideo');
    const canvas = $<HTMLCanvasElement>('thumbCanvas');
    const ctx = canvas.getContext('2d');
    let busy = false;

    const captureOnce = () => {
      if (!ctx || busy || !state?.connected || video.videoWidth === 0) return;
      busy = true;
      const scale = Math.min(1, maxWidth / video.videoWidth);
      const w = Math.max(160, Math.round(video.videoWidth * scale));
      const h = Math.max(90, Math.round(video.videoHeight * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.drawImage(video, 0, 0, w, h);
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            busy = false;
            return;
          }
          blob
            .arrayBuffer()
            .then((buf) => api.sendThumbFrame(buf, w, h))
            .finally(() => {
              busy = false;
            });
        },
        'image/jpeg',
        quality,
      );
    };

    captureOnce();
    thumbTimer = window.setInterval(captureOnce, Math.max(120, intervalMs));
  }

  function stopThumbCapture() {
    if (thumbTimer) {
      window.clearInterval(thumbTimer);
      thumbTimer = null;
      currentIntervalMs = 0;
    }
    if (thumbStream) {
      thumbStream.getTracks().forEach((t) => t.stop());
      thumbStream = null;
    }
  }

  // Renderers
  function render() {
    if (!state) return;

    const p = state.profile;
    const inpClass = $<HTMLInputElement>('inpClass');
    if (document.activeElement !== inpClass && !inpClass.value) inpClass.value = p.className;
    const inpSeat = $<HTMLInputElement>('inpSeat');
    if (document.activeElement !== inpSeat && !inpSeat.value) inpSeat.value = p.seatNo;
    const inpName = $<HTMLInputElement>('inpName');
    if (document.activeElement !== inpName && !inpName.value) inpName.value = p.name;

    // Header & compact bar
    $('stuHeaderTitle').textContent = state.connected ? state.roomName : '智课通 · 学生端';
    $('stuHeaderSub').textContent = state.connected
      ? `授课教师：${state.teacherName} · ${p.seatNo}号 ${p.name}`
      : '未连接教室';

    $('cmpDot').className = `dot ${state.connected ? 'dot-green' : 'dot-gray'}`;
    $('cmpTitle').textContent = state.connected ? `${state.roomName}` : '未连接教室';

    const cmpHand = $('btnCmpHand');
    cmpHand.textContent = state.handRaised ? '已举手' : '举手';
    cmpHand.className = state.handRaised ? 'raised' : '';

    const connBadge = $('connBadge');
    connBadge.textContent = state.connected ? '已连线' : '未连线';
    connBadge.className = state.connected ? 'badge badge-green' : 'badge badge-muted';

    $('connectedTools').style.display = state.connected ? 'flex' : 'none';
    $('connectPanel').style.display = state.connected ? 'none' : 'flex';

    // Exam Banner
    const exam = state.activeExam;
    const banner = $('examBanner');
    if (exam && exam.active) {
      banner.classList.add('active');
      $('examBannerTitle').textContent = `考试：${exam.title}`;
      const left = Math.max(0, Math.floor((exam.endsAt - Date.now()) / 1000));
      $('examBannerClock').textContent = `剩余 ${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
    } else {
      banner.classList.remove('active');
    }
    $('connRoomInfo').textContent = state.connected
      ? `${state.targetHost}:${state.targetPort}`
      : '';

    const raiseBtn = $('btnRaiseHand');
    raiseBtn.textContent = state.handRaised ? '取消举手' : '举手提问';
    raiseBtn.className = state.handRaised ? 'btn-danger btn-sm' : 'btn-amber btn-sm';

    // Discovered rooms
    const roomsList = $('discoveredRoomsList');
    const rooms = state.discoveredRooms || [];
    if (rooms.length === 0) {
      roomsList.innerHTML =
        '<div style="font-size:12px;color:var(--text-muted)">暂未发现局域网教师机，可等待 3 秒或下方手动输入 IP。</div>';
    } else {
      roomsList.innerHTML = '';
      for (const r of rooms) {
        const div = document.createElement('div');
        div.className = 'room-item';
        div.innerHTML = `
          <div>
            <div style="font-weight:600;font-size:13px">${escapeHtml(r.roomName)}</div>
            <div style="font-size:11.5px;color:var(--text-muted)" class="mono">${escapeHtml(r.teacherName)} · ${escapeHtml(r.host)}:${r.port}</div>
          </div>
          <button class="btn-primary btn-sm">加入</button>
        `;
        div.querySelector('button')?.addEventListener('click', async () => {
          await api.updateProfile({
            className: $<HTMLInputElement>('inpClass').value.trim(),
            seatNo: $<HTMLInputElement>('inpSeat').value.trim(),
            name: $<HTMLInputElement>('inpName').value.trim(),
          });
          await api.connect(r.host, r.port);
        });
        roomsList.appendChild(div);
      }
    }

    // Active Quiz
    const quizWrap = $('activeQuizWrap');
    if (state.activeQuiz && state.activeQuiz.active) {
      quizWrap.style.display = 'block';
      const q = state.activeQuiz;
      if (state.quizAlreadySubmitted) {
        quizWrap.innerHTML = `
          <div class="quiz-box">
            <strong>随堂快测（已提交）</strong>
            <div style="font-size:13px">${escapeHtml(q.question)}</div>
            <span class="badge badge-green">答案已发送给老师</span>
          </div>
        `;
      } else {
        const inputType = q.type === 'multiple' ? 'checkbox' : 'radio';
        const optsHtml = q.options
          .map(
            (o: any) => `
          <label class="quiz-opt">
            <input type="${inputType}" name="quizChoice" value="${escapeHtml(o.key)}" />
            <strong class="mono">${escapeHtml(o.key)}.</strong>
            <span>${escapeHtml(o.text)}</span>
          </label>
        `,
          )
          .join('');
        quizWrap.innerHTML = `
          <div class="quiz-box">
            <strong>随堂快测 · 请作答</strong>
            <div style="font-size:13.5px;font-weight:600">${escapeHtml(q.question)}</div>
            ${optsHtml}
            <button class="btn-primary btn-sm" id="btnSubmitQuiz">提交答案</button>
          </div>
        `;
        $('btnSubmitQuiz').addEventListener('click', async () => {
          const checked = Array.from(
            quizWrap.querySelectorAll<HTMLInputElement>('input[name="quizChoice"]:checked'),
          ).map((el) => el.value);
          if (checked.length === 0) {
            showToast('请先选择答案');
            return;
          }
          await api.submitQuizAnswer(q.quizId, checked);
          showToast('答案已提交');
        });
      }
    } else {
      quizWrap.style.display = 'none';
    }

    // Submissions
    const subList = $('submissionList');
    const subs = state.submissions || [];
    subList.innerHTML =
      subs.length === 0
        ? '<div style="font-size:12px;color:var(--text-muted)">暂无提交记录</div>'
        : subs
            .map(
              (s: any) => `
          <div class="item-row">
            <div style="min-width:0;overflow:hidden;text-overflow:ellipsis">${escapeHtml(s.savedName)}</div>
            <span class="badge badge-green mono">${formatTime(s.ts)}</span>
          </div>
        `,
            )
            .join('');

    // Materials
    const matList = $('materialList');
    const mats = state.materials || [];
    if (mats.length === 0) {
      matList.innerHTML =
        '<div style="font-size:12px;color:var(--text-muted)">老师暂未下发课件。</div>';
    } else {
      matList.innerHTML = '';
      for (const m of mats) {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = `
          <div style="min-width:0;overflow:hidden;text-overflow:ellipsis">
            <div style="font-weight:600">${escapeHtml(m.fileName)}</div>
            <div style="font-size:11.5px;color:var(--text-muted)">${m.status === 'saved' ? '已保存至桌面' : m.status === 'downloading' ? '下载中…' : '下载失败'}</div>
          </div>
          ${m.savedPath ? '<button class="btn-sm">打开</button>' : ''}
        `;
        row.querySelector('button')?.addEventListener('click', () => {
          void api.openPath(m.savedPath);
        });
        matList.appendChild(row);
      }
    }

    // Messages
    const msgList = $('msgList');
    const msgs = state.messages || [];
    msgList.innerHTML =
      msgs.length === 0
        ? '<div style="font-size:12px;color:var(--text-muted)">暂无课堂消息</div>'
        : msgs
            .map(
              (m: any) => `
          <div class="msg-bubble${m.self ? ' self' : ''}${m.urgent ? ' urgent' : ''}">
            <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-bottom:2px">
              <strong>${escapeHtml(m.from)}</strong>
              <span class="mono">${formatTime(m.ts)}</span>
            </div>
            <div>${escapeHtml(m.text)}</div>
          </div>
        `,
            )
            .join('');
    msgList.scrollTop = msgList.scrollHeight;

    // Thumbnail upload loop
    if (state.connected) {
      const cfg = state.monitorConfig || { intervalMs: 2500, maxWidth: 420, quality: 0.55 };
      void ensureThumbCapture(cfg.intervalMs, cfg.maxWidth, cfg.quality);
    } else {
      stopThumbCapture();
    }
  }

  api.onState((next: any) => {
    state = next;
    render();
  });

  api.getState().then((init: any) => {
    state = init;
    render();
  });
})();
