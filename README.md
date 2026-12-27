# 🎱 卓球在线 (Billiards Online)

一款支持 **电脑桌面端（可安装为 PWA 桌面应用）**、**手机端（竖屏自动旋转为大尺寸竖排球桌）** 与 **好友远程联机** 的网页台球游戏。零外部依赖，仅需 Node.js 即可秒级启动。

## 核心特性

- **好友远程联机**：一键创建房间，生成 6 位房间号与专属邀请链接（`?room=XXXXXX`），好友在电脑或手机浏览器直接打开即可实时对战，支持第 3 位好友观战、实时瞄准同步、快捷表情、房间聊天、断线 60 秒内自动重连恢复座位、再来一局互换开球权。
- **电脑 + 手机全端适配**：
  - 电脑端：鼠标瞄准、按住左键向后拖拽蓄力松手出杆、`Shift`/滚轮精准微调、`空格`/右键锁定瞄准，且支持 Chrome/Edge 一键“安装为桌面应用”。
  - 手机端：**竖屏自动 90° 旋转为竖排球桌**（球体面积放大约 2 倍），手指轻滑桌面平滑瞄准（防误触出杆），通过底部拉杆条与 `↺/↻` 微调按钮精准击球；横屏同样自适应。
- **高拟真 240Hz 共享物理与 3D 滚球渲染**：
  - 服务端与客户端共享同一套确定性物理引擎（防作弊、零不同步）。
  - 真实刚体球滑动/滚动摩擦模型：支持 **高杆跟进、低杆拉回、定杆、左/右加塞碰库变线**。
  - Canvas 2D 3D 球体旋转矩阵渲染：花色球条纹、号码圈与母球红点在桌面上真实 3D 滚动。
- **多种玩法与音效**：经典 8 球、美式 9 球、人机对战（休闲/标准/大师 AI）、本地双人同屏、自由练习模式；内置 Web Audio 合成碰撞、碰库、落袋与提示音效；3 套可切换球桌台呢主题（祖母绿 / 赛事蓝 / 复古酒红）。

## 快速启动

环境要求：Node.js `>= 18`（无需 `npm install`）。

```bash
cd /home/ecs-user/billiards-game
npm start
```

默认监听 `0.0.0.0:3800`，可通过环境变量自定义端口：

```bash
PORT=8080 npm start
```

运行自动化测试：

```bash
npm test
```

## 让远程好友（电脑 / 手机）访问

1. **同一局域网（Wi-Fi）**：启动后终端会自动打印 `http://<局域网IP>:3800`，手机连接同一 Wi-Fi 打开该链接即可访问。
2. **公网服务器 / 远程好友联机**：
   - 在云服务器安全组 / 防火墙中放行对应端口（例如 `3800`），好友直接访问 `http://<服务器公网IP>:3800` 或点击你复制的邀请链接 `http://<服务器公网IP>:3800/?room=XXXXXX`。
   - 若绑定域名并启用 HTTPS（推荐，可在微信/Safari 中获得最佳体验与桌面 PWA 安装支持），Nginx 反向代理参考配置如下（必须开启 WebSocket 升级头）：

```nginx
server {
    listen 443 ssl http2;
    server_name pool.example.com;

    # ssl_certificate ...
    # ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:3800;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /ws {
        proxy_pass http://127.0.0.1:3800/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```
