# 🚀 SPACE RUNNER 3D — 실시간 멀티플레이

링크 하나만 공유하면 **같은 우주(방)에서 최대 24명이 실시간으로 서로의 로켓을 보며 경쟁**하는 3D 우주 러너 게임입니다.
원본 싱글플레이 HTML 게임의 게임플레이·로켓 디자인·장애물·사운드·조작을 그대로 유지하면서, 방 코드 기반 실시간 멀티플레이 서버와 참전 로비/HUD를 추가했습니다.

```
space-runner-multiplayer/
├── package.json        # Express + ws (의존성 2개, 빌드 단계 없음)
├── server.js           # 정적 파일 서빙 · /health · /api/room/new · WebSocket 방 서버
├── public/
│   ├── index.html      # 게임 전체 (Three.js 0.128 CDN 로드, 인라인 스크립트 1개)
│   └── bgm.mp3         # 원본에 base64로 박혀 있던 48초 BGM (961 KB) 추출 파일
├── render.yaml         # Render.com Blueprint (무료 플랜 Node 웹 서비스)
├── Dockerfile          # node:20-alpine (Railway / Fly.io / Docker 용)
├── .dockerignore / .gitignore
└── README.md
```

---

## 1. 무엇이 들어 있나요?

### 게임 (원본 그대로 보존)
- 실제 로켓 모델(노즈콘·동체·안정핀·엔진·화염), 소행성 벨트, 유성우, 행성(고리 포함), 블랙홀, 스테이지 5단계
- SPACE GATE, 아이템(실드 +30 / 부스트 +45 / 점수 +700 / 타임 슬로우), Near-Miss 콤보, FEVER ×2, 랜덤 이벤트
- 배경음악(BGM) / 엔진 사운드 / 효과음, 음악 ON/OFF(M키)
- 키보드: **WASD / 방향키** 이동, **Space** 부스터, **M** 음악
- 모바일 터치: 왼쪽 가상 조이스틱 이동, 오른쪽 **BOOST** 버튼, **♪ 음악** 토글

### 새로 추가된 실시간 멀티플레이
- **참전 로비**: 닉네임(localStorage 기억) · 방 코드(`?room=CODE` 자동 입력) · 네온 색상 8종 선택 ·
  `참전하기` / `새 방 만들기`(6자리 코드 발급 + URL 갱신 + 링크 복사) · 연결 상태 표시
  (`연결됨` / `연결 중...` / `오프라인(솔로)`)
- **같은 방의 다른 플레이어 로켓**이 3D 공간에 실시간으로 렌더링
  - 색상별 라이트웨이트 로켓 + 부스터 화염 + 남은 실드량에 따라 투명도가 달라지는 반투명 실드 구체
  - 15Hz 스냅샷을 보간(lerp)해서 부드럽게 이동, 내 로켓과 겹치면 자연스럽게 살짝 뒤로 물러나 나란히 주행
  - 로켓 위에 캔버스 스프라이트(닉네임 + 점수 배지), 추락 시 폭발 + 페이드아웃
- **HUD**
  - 방 바: 방 코드 · 접속 인원 · 연결 상태 · `링크 복사` · `방 나가기`
  - 실시간 리더보드: 순위 · 색 점 · 닉네임 · 점수 · 생존/KO (내 행은 강조)
  - 이벤트 토스트: `"○○님이 참전했습니다!"`, `"○○님이 충돌했습니다"`, `"○○님이 퇴장했습니다"`
  - 게임 오버: **방 순위(○위 / ○명)** + 방 리더보드 + 즉시 `다시 참전` 버튼
- **서버 오프라인 폴백**: 서버에 연결할 수 없으면 자동으로 `오프라인(솔로)`로 전환되어 혼자서도 그대로 플레이됩니다.
  (연결이 되면 자동으로 온라인 방으로 복귀합니다.)

---

## 2. 실시간 멀티플레이 동작 방식

- **전송**: 브라우저 ↔ 서버 `WebSocket` (`/ws`, 루트 `/` 도 허용). 서버는 같은 HTTP 서버에 업그레이드로 붙습니다.
- **방**: 방 코드는 영문+숫자만 남겨 대문자로 정규화하며 최대 12자입니다. 비워 두면 기본 방 `MAIN`.
  방은 처음 입장할 때 생성되고, 방 `seed`(난수)가 함께 배정되어 같은 방의 모든 클라이언트가 **동일한 별하늘(별 위치·색조)** 을 봅니다.
  방 인원이 0이 되면 즉시 정리됩니다.
- **틱**: 서버는 약 **15Hz**(66ms)마다 방 전체 스냅샷을 브로드캐스트합니다(변화가 없으면 1초에 한 번만).
  클라이언트는 60ms 간격으로 자기 로켓 상태를 보냅니다. 페이로드는 짧은 키(`i,n,c,x,y,rz,rx,b,s,hu,sc,st,al,d`)를 써서 가볍습니다.
- **프로토콜 요약**

  | 방향 | 메시지 | 내용 |
  |---|---|---|
  | C→S | `join` | `{room, name, color}` 방 입장(이미 입장 중이면 방 이동) |
  | C→S | `state` | `{x,y,rotZ,rotX,boosting,shield,hull,score,stage,distance,alive}` |
  | C→S | `ping` / `leave` | 접속 유지(5초 간격) / 로비로 나가기 |
  | S→C | `welcome` | `{id, room, roomSeed, name, color, players[]}` |
  | S→C | `snap` | `{room, seed, p:[…플레이어 전원]}` |
  | S→C | `event` | `{kind:'join'|'leave'|'crash', id, name, color, x?, y?}` |
  | S→C | `error` / `timeout` | `ROOM_FULL` / `SERVER_FULL`, 30초 이상 ping이 없으면 방에서 제외 |

- **검증·정리**: 닉네임은 제어문자·`<`/`>` 제거 후 16자 제한, 빈 이름은 `파일럿N`, 중복 이름은 `이름 2`처럼 구분.
  색상은 `#rrggbb`만 허용하고 미선택 시 방에서 덜 쓰인 네온 색을 자동 배정합니다.
  좌표·점수·실드 등 수치는 서버에서 범위를 제한(clamp)합니다. 클라이언트는 모든 닉네임을 `textContent`/캔버스 `fillText`로만 그립니다(XSS 방지).
  끊긴 소켓(ping/pong 하트비트)과 30초 이상 응답 없는 플레이어, 빈 방은 자동 정리됩니다.
- **안내(정직한 한계)**: 장애물 충돌·아이템·게이트·Near-Miss 판정은 **각 클라이언트에서 계산**합니다.
  제로 렉에 가까운 조작감을 위한 설계로, 서버가 장애물 배치나 충돌을 검증하는 **권위형(anti-cheat) 서버가 아닙니다**.
  서버가 보장하는 것은 방 멤버십·닉네임/색 배정·스냅샷 순서이며, 점수는 클라이언트가 보고하는 값을 그대로 반영합니다.
  지인끼리 링크로 즐기는 용도에 맞춰져 있습니다.

---

## 3. 로컬 실행

Node.js 18 이상이 필요합니다.

```bash
cd space-runner-multiplayer
npm install
npm start
# → http://localhost:3000
```

- `http://localhost:3000/health` → `{"ok":true,"rooms":0,"players":0}`
- 같은 Wi-Fi의 다른 기기에서 접속하려면 `http://<내 PC IP>:3000/?room=TEST` 로 접속하면 됩니다.
- 환경 변수: `PORT`(기본 `3000`), `HOST`(기본 `0.0.0.0`)
- Docker:

```bash
docker build -t space-runner .
docker run -p 3000:3000 space-runner
```

> 참고: Three.js는 CDN(`cdn.jsdelivr.net/npm/three@0.128.0`)에서 불러옵니다. 플레이어 기기에 인터넷이 필요합니다.
> `public/index.html` 만 단독으로 열어도(`file://`) 서버 없이 솔로 플레이와 BGM은 그대로 동작합니다.

---

## 4. 무료 배포 가이드 — Render.com

`render.yaml` Blueprint가 포함되어 있어 저장소만 올리면 끝납니다. (Render 무료 플랜은 WebSocket을 지원합니다.)

### 4-1. GitHub에 올리기
1. GitHub에서 새 저장소를 만듭니다(Public/Private 모두 가능).
2. 이 폴더에서 아래를 실행합니다. (`node_modules`는 `.gitignore`로 제외되어 있습니다.)

```bash
git init
git add .
git commit -m "SPACE RUNNER 3D realtime multiplayer"
git branch -M main
git remote add origin https://github.com/<내-ID>/space-runner-multiplayer.git
git push -u origin main
```

### 4-2. Render에 배포하기
1. [render.com](https://render.com) 로그인 → **New +** → **Blueprint** → 방금 만든 저장소 선택 → **Apply**.
2. `render.yaml` 값이 자동 입력됩니다.
   - Runtime: Node · Plan: **Free** · Region: **Singapore** · Health Check Path: `/health`
   - Build Command: `npm install --omit=dev` · Start Command: `npm start`
3. (Blueprint 대신 수동으로 하려면) **New +** → **Web Service** → 저장소 선택 →
   Runtime `Node`, Build `npm install --omit=dev`, Start `npm start`, Instance Type `Free`, Health Check `/health`.
4. 배포가 끝나면 `https://<서비스이름>.onrender.com` 주소가 나옵니다.

### 4-3. 링크 공유하기
- 기본 방으로 초대: `https://<서비스이름>.onrender.com/`
- 특정 방으로 초대: `https://<서비스이름>.onrender.com/?room=친구방코드`
- 게임 안에서 **새 방 만들기**를 누르면 6자리 코드가 만들어지고 URL이 `?room=코드`로 바뀌며 초대 링크가 클립보드에 복사됩니다.
  방 바의 **링크 복사** 버튼도 같은 링크(`origin + '/?room=' + 코드`)를 복사합니다.
- 링크를 받은 사람은 로비에서 닉네임만 확인하고 **참전하기**를 누르면 같은 방에 자동 입장합니다.

### 무료 플랜 주의사항
- Render 무료 인스턴스는 **약 15분간 트래픽이 없으면 잠들고**, 다음 접속 시 깨어나는 데 30초~1분 정도 걸립니다.
  (첫 접속자는 페이지가 로딩되는 동안 잠시 기다려 주세요. 두 번째 사람부터는 바로 붙습니다.)
- 재배포/재시작 시 방 목록은 메모리 기반이라 초기화됩니다.
- 국가별 리전 선택: 한국에서 가장 가까운 리전은 `singapore`입니다(`render.yaml`에 지정됨).

---

## 5. 방 코드(`?room=CODE`) 사용법

| 방법 | 결과 |
|---|---|
| `/?room=SPACE1` 로 접속 | 로비의 방 코드 칸에 `SPACE1` 자동 입력 |
| 로비에서 방 코드 직접 입력 | 영문/숫자 외 문자는 자동 제거, 대문자 변환, 최대 12자 |
| `새 방 만들기` 클릭 | 서버가 6자리 코드(혼동되는 I/O/0/1 제외) 발급 → URL 갱신 + 링크 복사 |
| 방 코드 비우고 참전 | 기본 방 `MAIN` |
| 게임 중 `방 나가기` | 방에서 나오고 상대에게 "퇴장" 토스트, 다시 로비로 |

---

## 6. 기타 배포 (Railway / Fly.io / Docker)

`Dockerfile`이 포함되어 있습니다.

```bash
# 예: Fly.io
fly launch --no-deploy        # Dockerfile 자동 감지
fly deploy

# 예: Railway
railway up                    # 또는 GitHub 연결 후 Dockerfile 자동 빌드
```

- 어떤 호스팅이든 **WebSocket 업그레이드**가 허용되어야 하며(일반적인 PaaS는 모두 지원), `PORT` 환경 변수를 사용합니다.
- 리버스 프록시가 있다면 `/ws` 경로의 Upgrade 헤더를 통과시켜 주세요.

---

## 7. 트러블슈팅

- **로비에 `오프라인(솔로)`으로 표시됨** → 서버가 떠 있는지(`GET /health`), `ws(s)://<호스트>/ws` 업그레이드가 프록시에서 허용되는지 확인하세요.
  이 상태에서도 게임은 혼자 정상 동작하며, 서버가 살아나면 자동 재연결됩니다.
- **`방 인원 초과` 토스트** → 한 방 최대 24명입니다. `새 방 만들기`로 다른 방을 쓰세요.
- **소리 재생이 차단됨** → 브라우저 자동재생 정책 때문입니다. 화면을 한 번 클릭하거나 `M`키로 음악을 다시 켜세요.
- **50인 이상이 필요한 경우** → `server.js`의 `MAX_PLAYERS_PER_ROOM`(24)을 조정하고, 호스팅 플랜의 대역폭을 확인하세요.
