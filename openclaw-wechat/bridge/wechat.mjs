/**
 * GeweChat 服务通信模块
 * 适配 GeweChat Docker (xleat/gewe) API — 端口 2531
 */

import axios from 'axios';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { delay, backoffDelay, isChatRoom, parseMessageContent } from './utils.mjs';
import * as logger from './logger.mjs';

/**
 * GeweChat 服务 API 客户端
 */
class WechatService {
  constructor(config) {
    this.host = config.host || '127.0.0.1';
    this.port = config.port || 2531;
    this.baseUrl = `http://${this.host}:${this.port}`;
    this.callbackPort = config.callbackPort || 9988;

    // GeweChat 认证
    this.geweToken = config.geweToken || '';
    this.appId = config.appId || '';

    // 登录轮询用
    this.loginUuid = '';

    // 回调服务器（替代 WebSocket）
    this.callbackServer = null;
    this.callbackRunning = false;

    // 重连状态
    this.shouldReconnect = true;
    this.reconnectAttempts = 0;

    // 消息处理回调
    this.onMessage = null;
    this.onQrCode = null;
    this.onLoginSuccess = null;
    this.onLoginExpired = null;
    this.onError = null;

    // 状态
    this.loginState = 0;
    this.currentUser = null;
    this.myWxid = '';

    // 消息去重
    this.seenMsgIds = new Set();
    this.MAX_SEEN = 1000;

    // 图片服务目录
    this.mediaDir = path.join(os.homedir(), '.openclaw', 'media', 'gewe-serve');

    // HTTP 客户端
    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 30000,
      headers: this.geweToken
        ? { 'Content-Type': 'application/json', 'X-GEWE-TOKEN': this.geweToken }
        : { 'Content-Type': 'application/json' },
    });
  }

  // ─── 认证 ──────────────────────────────────────────────

  /**
   * 获取或验证 GeweChat Token
   */
  async ensureToken() {
    if (this.geweToken) {
      this.http.defaults.headers['X-GEWE-TOKEN'] = this.geweToken;
      return this.geweToken;
    }

    try {
      logger.info('正在获取 GeweChat Token...');
      const resp = await axios.post(`${this.baseUrl}/v2/api/tools/getTokenId`, {}, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 10000,
      });

      if (resp.data?.ret === 200 && resp.data?.data) {
        this.geweToken = resp.data.data;
        this.http.defaults.headers['X-GEWE-TOKEN'] = this.geweToken;
        logger.success(`GeweChat Token 已获取: ${this.geweToken.substring(0, 8)}...`);
        return this.geweToken;
      }

      throw new Error(resp.data?.msg || '获取 Token 失败');
    } catch (error) {
      logger.error('获取 GeweChat Token 失败', error.message);
      throw error;
    }
  }

  // ─── 登录 ──────────────────────────────────────────────

  /**
   * 免扫码重连（使用已保存的 appId）
   */
  async wakeUpLogin() {
    if (!this.appId) {
      logger.warn('没有保存的 appId，无法免扫码重连');
      return false;
    }

    try {
      logger.info(`尝试免扫码重连 (appId=${this.appId.substring(0, 8)}...)...`);
      const resp = await this.http.post('/v2/api/login/reconnection', {
        appId: this.appId,
      });

      if (resp.data?.ret === 200) {
        logger.success('免扫码重连成功');
        this.loginState = 1;
        return true;
      }

      logger.warn('免扫码重连失败:', resp.data?.msg || '未知原因');
      return false;
    } catch (error) {
      logger.warn('免扫码重连失败', error.message);
      return false;
    }
  }

  /**
   * 获取登录二维码
   */
  async getLoginQrCode() {
    try {
      const resp = await this.http.post('/v2/api/login/getLoginQrCode', {
        appId: this.appId || '',
        type: 'ipad',
        regionId: '440000',
      });

      if (resp.data?.ret === 200 && resp.data?.data) {
        const data = resp.data.data;

        // 保存 appId 和 uuid
        if (data.appId) {
          this.appId = data.appId;
        }
        if (data.uuid) {
          this.loginUuid = data.uuid;
        }

        // 触发 QR code 回调
        const qrContent = data.qrData || data.qrImgBase64 || '';
        if (this.onQrCode && qrContent) {
          this.onQrCode(qrContent);
        }

        return data;
      }

      throw new Error(resp.data?.msg || '获取二维码失败');
    } catch (error) {
      logger.error('获取登录二维码失败', error.message);
      throw error;
    }
  }

  /**
   * 检查登录状态
   */
  async getLoginStatus() {
    try {
      // 如果已登录，用 checkOnline 做心跳
      if (this.loginState === 1 && this.appId) {
        const resp = await this.http.post('/v2/api/login/checkOnline', {
          appId: this.appId,
        });

        if (resp.data?.ret === 200) {
          return { loginState: 1 };
        }

        // 掉线了
        this.loginState = 0;
        if (this.onLoginExpired) {
          this.onLoginExpired();
        }
        return { loginState: 0 };
      }

      // 登录流程中，轮询 checkLogin
      if (!this.loginUuid || !this.appId) {
        return { loginState: 0 };
      }

      const resp = await this.http.post('/v2/api/login/checkLogin', {
        appId: this.appId,
        uuid: this.loginUuid,
      });

      if (resp.data?.ret === 200 && resp.data?.data) {
        const status = resp.data.data.status;

        if (status === 2) {
          // 登录成功
          this.loginState = 1;
          const loginInfo = resp.data.data.loginInfo || {};
          this.myWxid = loginInfo.wxid || '';
          this.currentUser = { loginTime: Date.now(), ...loginInfo };

          if (this.onLoginSuccess) {
            this.onLoginSuccess(loginInfo);
          }

          return { loginState: 1, ...loginInfo };
        }

        // status 0=未扫, 1=已扫待确认
        return { loginState: 0, scanStatus: status };
      }

      return { loginState: 0 };
    } catch (error) {
      // 超时或网络错误不算致命，返回未登录状态
      if (error.code === 'ECONNREFUSED' || error.code === 'ECONNABORTED') {
        throw error; // 服务没跑，向上抛
      }
      logger.error('检查登录状态失败', error.message);
      return { loginState: 0 };
    }
  }

  /**
   * 等待登录完成
   */
  async waitForLogin(interval = 2000, timeout = 120000) {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const status = await this.getLoginStatus();

      if (status.loginState === 1) {
        logger.success(`微信登录成功 (wxid=${this.myWxid || 'unknown'})`);
        return true;
      }

      if (status.scanStatus === 1) {
        logger.info('已扫码，等待确认...');
      }

      await delay(interval);
    }

    throw new Error('等待登录超时');
  }

  // ─── 消息发送 ──────────────────────────────────────────

  /**
   * 发送文本消息
   */
  async sendTextMessage(toUser, content) {
    try {
      const resp = await this.http.post('/v2/api/message/postText', {
        appId: this.appId,
        toWxid: toUser,
        content: content,
        ats: '',
      });

      if (resp.data?.ret === 200) {
        return true;
      }

      logger.warn('发送文本失败:', resp.data?.msg);
      return false;
    } catch (error) {
      logger.error('发送文本消息失败', error.message);
      return false;
    }
  }

  /**
   * 发送图片消息
   * GeweChat 需要图片 URL（不是 base64），所以先通过 HTTP 服务图片
   */
  async sendImageMessage(toUser, imagePath) {
    try {
      if (!fs.existsSync(imagePath)) {
        logger.error('图片文件不存在', imagePath);
        return false;
      }

      // 确保媒体服务目录存在
      if (!fs.existsSync(this.mediaDir)) {
        fs.mkdirSync(this.mediaDir, { recursive: true });
      }

      // 复制图片到服务目录
      const filename = `${Date.now()}_${path.basename(imagePath)}`;
      const servePath = path.join(this.mediaDir, filename);
      fs.copyFileSync(imagePath, servePath);

      const imgUrl = `http://127.0.0.1:${this.callbackPort}/media/${filename}`;
      logger.info(`发送图片 to=${toUser} url=${imgUrl}`);

      const resp = await this.http.post('/v2/api/message/postImage', {
        appId: this.appId,
        toWxid: toUser,
        imgUrl: imgUrl,
      });

      // 30 秒后清理临时文件
      setTimeout(() => {
        try { fs.unlinkSync(servePath); } catch (e) { /* ignore */ }
      }, 30000);

      if (resp.data?.ret === 200) {
        return true;
      }

      logger.warn('发送图片失败:', resp.data?.msg);
      return false;
    } catch (error) {
      logger.error('发送图片消息失败', error.message);
      return false;
    }
  }

  // ─── 媒体下载 ──────────────────────────────────────────

  /**
   * 下载图片
   * @param {object} params
   * @param {string} params.xml - 原始消息 XML 内容
   * @param {number} [params.type=2] - 图片类型 (2=HD)
   * @returns {Promise<Buffer|null>}
   */
  async downloadImage(params) {
    const { xml, type = 2 } = params;

    if (!xml) {
      logger.warn('下载图片缺少 xml 参数');
      return null;
    }

    try {
      logger.info('开始下载图片...');

      const resp = await this.http.post('/v2/api/message/downloadImage', {
        appId: this.appId,
        xml: xml,
        type: type,
      });

      if (resp.data?.ret === 200 && resp.data?.data) {
        const imgData = resp.data.data;

        // 返回可能是 URL 或 base64
        if (typeof imgData === 'string' && imgData.startsWith('http')) {
          const imgResp = await axios.get(imgData, {
            responseType: 'arraybuffer',
            timeout: 30000,
          });
          logger.success(`图片下载完成 (URL) size=${imgResp.data.length}`);
          return Buffer.from(imgResp.data);
        }

        // base64 数据
        if (typeof imgData === 'string') {
          const buf = Buffer.from(imgData, 'base64');
          logger.success(`图片下载完成 (base64) size=${buf.length}`);
          return buf;
        }

        // 可能是对象 {fileUrl: "..."} 格式
        if (imgData.fileUrl) {
          const imgResp = await axios.get(imgData.fileUrl, {
            responseType: 'arraybuffer',
            timeout: 30000,
          });
          logger.success(`图片下载完成 (fileUrl) size=${imgResp.data.length}`);
          return Buffer.from(imgResp.data);
        }

        logger.warn('图片数据格式未知:', typeof imgData);
        return null;
      }

      logger.warn('下载图片失败:', resp.data?.msg);
      return null;
    } catch (error) {
      logger.error('下载图片失败', error.message);
      return null;
    }
  }

  // ─── 回调服务器（替代 WebSocket） ─────────────────────

  /**
   * 启动回调 HTTP 服务器 + 注册回调地址
   * 外部通过 connectWebSocket() 调用（保持接口兼容）
   */
  connectWebSocket() {
    this.startCallbackServer();
  }

  /**
   * 启动 HTTP 回调服务器
   */
  startCallbackServer() {
    // 确保媒体目录存在
    if (!fs.existsSync(this.mediaDir)) {
      fs.mkdirSync(this.mediaDir, { recursive: true });
    }

    this.callbackServer = http.createServer((req, res) => {
      // POST /callback — GeweChat 消息回调
      if (req.method === 'POST' && req.url === '/callback') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ret":200}');

          try {
            const msg = JSON.parse(body);
            this.handleCallbackMessage(msg);
          } catch (e) {
            logger.error('解析回调消息失败', e.message);
          }
        });
        return;
      }

      // GET /media/<filename> — 给 GeweChat 拉取图片
      if (req.method === 'GET' && req.url?.startsWith('/media/')) {
        const filename = decodeURIComponent(req.url.replace('/media/', ''));
        const filePath = path.join(this.mediaDir, filename);

        if (fs.existsSync(filePath)) {
          const data = fs.readFileSync(filePath);
          const ext = path.extname(filename).toLowerCase();
          const mime = ext === '.png' ? 'image/png'
            : ext === '.gif' ? 'image/gif'
            : ext === '.webp' ? 'image/webp'
            : 'image/jpeg';
          res.writeHead(200, { 'Content-Type': mime });
          res.end(data);
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
        return;
      }

      // GET /health — 健康检查
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200);
        res.end('ok');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    this.callbackServer.listen(this.callbackPort, '0.0.0.0', () => {
      logger.success(`回调服务器已启动: http://127.0.0.1:${this.callbackPort}`);
      this.callbackRunning = true;
    });

    this.callbackServer.on('error', (err) => {
      logger.error('回调服务器错误', err.message);
      if (this.onError) {
        this.onError(err);
      }
    });

    // 注册回调地址到 GeweChat
    this.registerCallback();
  }

  /**
   * 向 GeweChat 注册回调地址
   */
  async registerCallback() {
    const callbackUrl = `http://127.0.0.1:${this.callbackPort}/callback`;

    try {
      logger.info(`注册回调地址: ${callbackUrl}`);

      const resp = await this.http.post('/v2/api/tools/setCallback', {
        token: this.geweToken,
        callbackUrl: callbackUrl,
      });

      if (resp.data?.ret === 200) {
        logger.success('回调地址注册成功');
      } else {
        logger.error('注册回调地址失败:', resp.data?.msg);
      }
    } catch (error) {
      logger.error('注册回调地址失败', error.message);
    }
  }

  /**
   * 处理 GeweChat 回调消息
   */
  handleCallbackMessage(body) {
    // 只处理 AddMsg（新消息）
    if (body.TypeName !== 'AddMsg') {
      logger.debug(`忽略非消息回调: TypeName=${body.TypeName}`);
      return;
    }

    const data = body.Data;
    if (!data) return;

    // 去重
    const dedupKey = `${body.Appid || ''}:${data.NewMsgId || data.MsgId || ''}`;
    if (this.seenMsgIds.has(dedupKey)) return;
    this.seenMsgIds.add(dedupKey);

    // 维护去重集合大小
    if (this.seenMsgIds.size > this.MAX_SEEN) {
      const arr = [...this.seenMsgIds];
      this.seenMsgIds = new Set(arr.slice(-800));
    }

    const fromUser = data.FromUserName?.string || '';
    const toUser = data.ToUserName?.string || '';
    const rawContent = data.Content?.string || '';
    const msgType = data.MsgType;

    // 过滤自己发的消息
    if (fromUser === this.myWxid) return;

    // 解析群消息：发送者 wxid 是 Content 的前缀 "wxid_xxx:\n实际内容"
    let actualFrom = fromUser;
    let content = rawContent;

    if (isChatRoom(fromUser)) {
      const nlIndex = rawContent.indexOf('\n');
      if (nlIndex > 0) {
        const prefix = rawContent.substring(0, nlIndex);
        if (prefix.endsWith(':') || prefix.includes(':')) {
          actualFrom = prefix.replace(/:$/, '');
          content = rawContent.substring(nlIndex + 1);
        }
      }
    }

    // 解析消息类型
    const parsed = parseMessageContent({
      content: content,
      msgType: msgType,
    });

    logger.info(`收到消息 from=${fromUser} sender=${actualFrom} type=${parsed.type} content=${content.substring(0, 50)}`);

    if (this.onMessage && content) {
      this.onMessage({
        from: fromUser,            // 群ID 或私聊 wxid
        to: toUser,
        content: parsed.content,
        type: parsed.type,
        msgType: msgType,
        timestamp: data.CreateTime || Math.floor(Date.now() / 1000),
        msgId: data.NewMsgId || data.MsgId,
        actualSender: actualFrom,  // 群聊中的实际发送者
        rawXml: rawContent,        // 保留原始 XML（图片下载需要）
      });
    }
  }

  /**
   * 停止回调服务器（兼容 disconnectWebSocket 接口）
   */
  disconnectWebSocket() {
    this.shouldReconnect = false;

    if (this.callbackServer) {
      this.callbackServer.close();
      this.callbackServer = null;
    }

    this.callbackRunning = false;
    logger.info('回调服务器已停止');
  }

  // ─── 事件与状态 ────────────────────────────────────────

  /**
   * 设置事件回调
   */
  on(event, callback) {
    switch (event) {
      case 'message':
        this.onMessage = callback;
        break;
      case 'qrcode':
        this.onQrCode = callback;
        break;
      case 'loginSuccess':
        this.onLoginSuccess = callback;
        break;
      case 'loginExpired':
        this.onLoginExpired = callback;
        break;
      case 'error':
        this.onError = callback;
        break;
    }
  }

  /**
   * 获取状态（保持字段名兼容）
   */
  getStatus() {
    return {
      loginState: this.loginState,
      wsConnected: this.callbackRunning,  // 兼容旧字段名
      hasAuthKey: !!this.geweToken,       // 兼容旧字段名
    };
  }
}

/**
 * 创建 GeweChat 服务实例
 */
function createWechatService(config) {
  return new WechatService(config);
}

export {
  WechatService,
  createWechatService,
};
