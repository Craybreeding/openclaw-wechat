/**
 * OpenClaw 微信桥接器
 * 连接微信 iPad 协议服务和 OpenClaw Gateway
 */

import { loadConfig, saveConfig, getGeweToken, saveGeweToken, getGeweAppId, saveGeweAppId, getAllowedUsers, addAllowedUser, isUserAllowed, getPairingCode, getPaths } from './config.mjs';
import * as logger from './logger.mjs';
import { delay, parseImageXml } from './utils.mjs';
import { randomBytes } from 'node:crypto';
import { GatewayConnection } from './gateway.mjs';
import { WechatService } from './wechat.mjs';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import path from 'node:path';

// 版本信息
const VERSION = '1.0.0';
const NAME = 'openclaw-wechat-bridge';

/**
 * 桥接器主类
 */
class Bridge {
  constructor() {
    this.config = null;
    this.gateway = null;
    this.wechat = null;
    this.running = false;
    this.pendingMessages = new Map();
    this.thinkingTimeouts = new Map();
  }

  /**
   * 初始化
   */
  async init() {
    // 加载配置
    this.config = loadConfig();

    // 设置日志级别
    logger.setLevel(this.config.logging.level);

    logger.title('OpenClaw 微信桥接器 (GeweChat)');
    logger.info(`版本: ${VERSION}`);

    // 首次运行检查
    if (this.config._isFirstRun) {
      logger.warn('检测到首次运行，请先运行: npm run setup');
      logger.info('或者手动配置 ~/.openclaw/openclaw-wechat.json');
      process.exit(1);
    }

    // 加载 GeweChat 凭证
    const geweToken = getGeweToken() || '';
    const geweAppId = getGeweAppId() || '';

    this.config.wechatService.geweToken = geweToken;
    this.config.wechatService.appId = geweAppId;

    logger.info('配置加载成功');
    if (geweToken) {
      logger.info(`GeweChat Token: ${geweToken.substring(0, 8)}...`);
    }
    if (geweAppId) {
      logger.info(`GeweChat AppId: ${geweAppId.substring(0, 8)}...`);
    }
  }

  /**
   * 获取并保存 GeweChat Token
   */
  async ensureGeweToken() {
    try {
      const token = await this.wechat.ensureToken();
      saveGeweToken(token);
      return token;
    } catch (error) {
      logger.error('获取 GeweChat Token 失败', error.message);
      throw error;
    }
  }

  /**
   * 启动
   */
  async start() {
    if (this.running) {
      logger.warn('桥接器已在运行中');
      return;
    }

    this.running = true;
    logger.separator();

    try {
      // 1. 检查并启动微信服务
      await this.checkAndStartWechatService();

      // 2. 检查登录状态
      await this.checkLoginStatus();

      // 3. 连接 OpenClaw Gateway
      await this.connectGateway();

      // 4. 启动微信消息监听
      this.startWechatListener();

      // 5. 准备就绪
      logger.separator();
      logger.success('🦞 微信助手已上线');
      logger.info('等待消息中...');
      logger.separator();

      // 保持运行
      this.keepAlive();

    } catch (error) {
      logger.error('启动失败', error.message);
      this.stop();
      throw error;
    }
  }

  /**
   * 检查 GeweChat 服务并初始化
   */
  async checkAndStartWechatService() {
    logger.info('检查 GeweChat 服务状态...');

    this.wechat = new WechatService({
      ...this.config.wechatService,
    });

    // 确保有 Token
    if (!this.wechat.geweToken) {
      logger.warn('未找到 GeweChat Token，正在获取...');
      await this.ensureGeweToken();
    }

    // 检查服务是否运行
    try {
      await this.wechat.getLoginStatus();
      logger.success('GeweChat 服务正在运行');
    } catch (error) {
      logger.warn('GeweChat 服务未运行');
      logger.info('请确认 Docker 容器在运行: docker ps | grep gewechat');
      throw new Error('GeweChat 服务未运行');
    }
  }

  /**
   * 检查登录状态
   */
  async checkLoginStatus() {
    logger.info('检查微信登录状态...');

    const status = await this.wechat.getLoginStatus();

    if (status.loginState === 1) {
      logger.success('微信已登录');
      logger.info(`登录时间: ${status.loginTime}`);
      logger.info(`在线时长: ${status.onlineTime}`);
      return;
    }

    // 未登录，先尝试唤醒登录（免扫码）
    logger.warn('微信未登录，尝试唤醒登录...');
    const wakeUpSuccess = await this.wechat.wakeUpLogin();

    if (wakeUpSuccess) {
      // 重连成功，保存 appId
      if (this.wechat.appId) {
        saveGeweAppId(this.wechat.appId);
      }
      return;
    }

    // 唤醒登录失败，显示二维码
    logger.warn('唤醒登录失败，正在获取二维码...');

    this.wechat.on('qrcode', (qrcodeUrl) => {
      logger.separator();
      logger.info('请使用微信扫描以下二维码登录:');
      // 在终端显示二维码
      qrcode.generate(qrcodeUrl, { small: true });
      console.log(`\n链接: ${qrcodeUrl}\n`);
      logger.separator();
    });

    try {
      await this.wechat.getLoginQrCode();
      // 保存 appId（getLoginQrCode 会返回）
      if (this.wechat.appId) {
        saveGeweAppId(this.wechat.appId);
      }
      await this.wechat.waitForLogin();
      // 登录成功后再次保存（确保最新状态）
      if (this.wechat.appId) {
        saveGeweAppId(this.wechat.appId);
      }
    } catch (error) {
      logger.error('登录超时或失败', error.message);
      throw error;
    }
  }

  /**
   * 连接 OpenClaw Gateway
   */
  async connectGateway() {
    logger.info(`连接 OpenClaw Gateway: ${this.config.gateway.url}`);

    this.gateway = new GatewayConnection({
      url: this.config.gateway.url,
      token: this.config.gateway.token,
      channelName: 'wechat',
      version: VERSION,
      maxReconnectAttempts: this.config.behavior.maxReconnectAttempts,
    });

    // 设置事件处理
    this.gateway.onConnected = () => {
      logger.success('Gateway 已连接并认证');
    };

    this.gateway.onDisconnected = (code, reason) => {
      logger.warn(`Gateway 连接断开: ${code} - ${reason || '无原因'}`);
    };

    this.gateway.onError = (error) => {
      logger.error('Gateway 错误', error.message);
    };

    this.gateway.onMessage = (payload) => {
      this.handleGatewayMessage(payload);
    };

    try {
      await this.gateway.connect();
    } catch (error) {
      logger.error('连接 Gateway 失败', error.message);
      logger.info('请确认 OpenClaw Gateway 正在运行');
      throw error;
    }
  }

  /**
   * 启动微信消息监听
   */
  startWechatListener() {
    logger.info('启动微信消息监听...');

    this.wechat.on('message', (message) => {
      this.handleWechatMessage(message);
    });

    this.wechat.on('loginExpired', () => {
      logger.warn('微信登录已失效，请重新扫码登录');
    });

    this.wechat.on('error', (error) => {
      logger.error('微信服务错误', error.message);
    });

    this.wechat.connectWebSocket();
  }

  /**
   * 处理微信消息（用户 → AI）
   */
  async handleWechatMessage(message) {
    logger.info(`收到消息 from=${message.from} type=${message.type}`);
    logger.debug('消息内容', message.content);

    const wxid = message.from;
    const content = message.content?.trim() || '';

    // 检查用户是否已授权
    if (!isUserAllowed(wxid)) {
      const pairingCode = getPairingCode();
      
      // 检查是否是配对码
      if (content.toUpperCase() === pairingCode) {
        // 配对成功
        addAllowedUser(wxid, '');
        logger.success(`用户 ${wxid} 配对成功`);
        await this.wechat.sendTextMessage(wxid, '✅ 配对成功！现在可以开始对话了。');
        return;
      }
      
      // 未授权且不是配对码，静默忽略
      logger.info(`未授权用户 ${wxid} 消息已忽略`);
      return;
    }

    try {
      let messageToSend = message.content;
      let attachments = [];

      // 处理图片消息
      if (message.type === 'image' && message.msgId) {
        logger.info('检测到图片消息，尝试下载...');

        // GeweChat: 用原始 XML 调用 downloadImage
        const rawXml = message.rawXml || message.content;
        if (rawXml) {
          const imagePath = await this.downloadAndSaveImage({
            xml: rawXml,
            type: 2, // HD
          });

          if (imagePath) {
            // 图片下载成功，添加到附件
            attachments.push({
              type: 'image',
              path: imagePath,
            });
            messageToSend = '[用户发送了一张图片]';
            logger.success(`图片已保存: ${imagePath}`);
          } else {
            messageToSend = '[用户发送了一张图片，但下载失败]';
            logger.warn('图片下载失败');
          }
        }
      }

      // 发送到 Gateway (使用 agent 方法)
      const agentParams = {
        message: messageToSend,
        agentId: 'main',
        sessionKey: `agent:main:wechat:${message.from}`,
        deliver: false,
      };

      // 如果有图片附件，添加到请求
      if (attachments.length > 0) {
        agentParams.attachments = attachments;
      }

      const response = await this.gateway.callAgent(agentParams);

      // 发送 AI 回复
      if (response && response.text) {
        const replyText = response.text.trim();
        logger.info(`AI 回复: ${replyText.substring(0, 50)}...`);
        
        // 检测回复中是否包含图片路径
        const imagePaths = this.extractImagePaths(replyText);
        
        if (imagePaths.length > 0) {
          // 先发送文字部分（去掉图片路径）
          let textOnly = replyText;
          for (const imgPath of imagePaths) {
            textOnly = textOnly.replace(imgPath, '[图片]');
          }
          textOnly = textOnly.replace(/`[图片]`/g, '[图片]').trim();
          
          if (textOnly && textOnly !== '[图片]') {
            await this.wechat.sendTextMessage(message.from, textOnly);
          }
          
          // 发送图片
          for (const imgPath of imagePaths) {
            logger.info(`发送图片: ${imgPath}`);
            const success = await this.wechat.sendImageMessage(message.from, imgPath);
            if (success) {
              logger.success(`图片发送成功: ${imgPath}`);
            } else {
              logger.warn(`图片发送失败: ${imgPath}`);
              await this.wechat.sendTextMessage(message.from, `图片发送失败，路径: ${imgPath}`);
            }
          }
        } else {
          // 没有图片，直接发送文字
          await this.wechat.sendTextMessage(message.from, replyText);
        }
      }

    } catch (error) {
      logger.error('处理消息失败', error);
      logger.error('错误堆栈', error.stack);

      // 发送错误提示
      try {
        await this.wechat.sendTextMessage(
          message.from,
          '抱歉，处理消息时出错，请稍后重试。'
        );
      } catch (e) {
        logger.error('发送错误提示失败', e.message);
      }
    }
  }

  /**
   * 从文本中提取图片路径
   */
  extractImagePaths(text) {
    const paths = [];
    
    // 匹配常见的图片路径格式
    // 1. /Users/.../xxx.jpg 或 /Users/.../xxx.png
    // 2. ~/xxx.jpg
    // 3. `路径` 格式
    const patterns = [
      /\/Users\/[^\s`'"\n]+\.(?:jpg|jpeg|png|gif|webp)/gi,
      /\/tmp\/[^\s`'"\n]+\.(?:jpg|jpeg|png|gif|webp)/gi,
      /~\/[^\s`'"\n]+\.(?:jpg|jpeg|png|gif|webp)/gi,
    ];
    
    for (const pattern of patterns) {
      const matches = text.match(pattern);
      if (matches) {
        for (const match of matches) {
          // 清理路径（去掉可能的 markdown 代码块标记）
          let cleanPath = match.replace(/`/g, '').trim();
          // 展开 ~
          if (cleanPath.startsWith('~/')) {
            cleanPath = cleanPath.replace('~', process.env.HOME || '/Users/laolin');
          }
          // 检查文件是否存在
          if (fs.existsSync(cleanPath)) {
            paths.push(cleanPath);
          }
        }
      }
    }
    
    return [...new Set(paths)]; // 去重
  }

  /**
   * 下载并保存图片
   */
  async downloadAndSaveImage(params) {
    try {
      const imageBuffer = await this.wechat.downloadImage(params);
      if (!imageBuffer) return null;

      // 保存到 ~/.openclaw/media/wechat/
      const paths = getPaths();
      const mediaDir = path.join(paths.configDir, 'media', 'wechat');
      
      if (!fs.existsSync(mediaDir)) {
        fs.mkdirSync(mediaDir, { recursive: true });
      }

      const filename = `${Date.now()}_${params.msgId}.jpg`;
      const filePath = path.join(mediaDir, filename);

      fs.writeFileSync(filePath, imageBuffer);
      return filePath;
    } catch (error) {
      logger.error('保存图片失败', error.message);
      return null;
    }
  }

  /**
   * 处理 Gateway 消息（AI → 用户）
   */
  async handleGatewayMessage(payload) {
    if (!payload || !payload.from) {
      return;
    }

    const from = payload.from;
    const content = payload.content || payload.message;

    if (!content) {
      return;
    }

    logger.info(`发送 AI 回复 to=${from}`);

    try {
      await this.wechat.sendTextMessage(from, content);
    } catch (error) {
      logger.error('发送消息失败', error.message);
    }
  }

  /**
   * 保持运行
   */
  keepAlive() {
    const heartbeatInterval = 30000; // 30秒

    const heartbeat = async () => {
      if (!this.running) return;

      try {
        // 检查 Gateway 状态
        const gatewayStatus = this.gateway.getStatus();
        if (!gatewayStatus.connected) {
          logger.warn('Gateway 未连接，等待重连...');
        }

        // 检查微信服务状态
        const wechatStatus = this.wechat.getStatus();
        if (wechatStatus.loginState !== 1) {
          logger.warn('微信未登录');
        }

      } catch (error) {
        logger.error('心跳检查失败', error.message);
      }
    };

    // 定时心跳
    const interval = setInterval(heartbeat, heartbeatInterval);

    // 优雅退出
    process.on('SIGINT', () => this.shutdown(interval));
    process.on('SIGTERM', () => this.shutdown(interval));

    // 未捕获异常处理
    process.on('uncaughtException', (error) => {
      logger.error('未捕获异常', error);
      this.shutdown(interval);
    });

    process.on('unhandledRejection', (reason) => {
      logger.error('未处理的 Promise 拒绝', reason);
    });
  }

  /**
   * 停止
   */
  stop() {
    this.running = false;

    if (this.gateway) {
      this.gateway.disconnect();
    }

    if (this.wechat) {
      this.wechat.disconnectWebSocket();
    }

    logger.info('桥接器已停止');
  }

  /**
   * 优雅退出
   */
  shutdown(interval) {
    logger.separator();
    logger.info('正在关闭...');
    clearInterval(interval);
    this.stop();
    process.exit(0);
  }
}

/**
 * 主入口
 */
async function main() {
  const bridge = new Bridge();

  try {
    await bridge.init();
    await bridge.start();
  } catch (error) {
    logger.error('启动失败', error.message);
    process.exit(1);
  }
}

// 启动
if (process.argv[1].endsWith('bridge.mjs')) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export { Bridge };
