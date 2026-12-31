# Samsung Browser AI Bridge

PC용 삼성 인터넷(Chromium 기반)의 로그인된 탭을 **Google Antigravity**에서 직접 읽고 조작할 수 있는 경량 로컬 브릿지입니다.

Chrome 확장 프로그램(Manifest V3)과 Python WebSocket + MCP 서버로 구성되며, 전체 HTML/DOM 대신 가시 텍스트와 상호작용 요소(`e1`, `e2`...)만 경량 JSON으로 추출해 토큰 사용량을 줄입니다.

## 주요 기능

- **경량 스냅샷 추출**: 가시 텍스트(최대 4,000자)와 상호작용 요소(`button`, `a`, `input`, `textarea`, `select`, `contenteditable`, `[role="textbox"]` 등)에 짧은 ID(`e1`, `e2`...) 부여
- **리치 웹 에디터 조작**: `pointerdown`→`mousedown`→`mouseup`→`click` 시퀀스, `contenteditable` `insertText` 입력(`append`, `press_enter`), 키보드 단축키 전송(`press_key`)
- **별도 창 / 백그라운드 탭 제어**: `tab_id` 지정으로 활성 탭을 전환하지 않고 백그라운드 탭 읽기·클릭·입력·이동 가능, 별도 창(`normal` / `minimized` / `maximized`) 생성 및 탭 목록 조회/닫기
- **URL 이동 & 북마크 연동**: `http`/`https` URL 이동 및 북마크 목록 조회·검색·열기
- **삼성 인터넷 자동 실행**: 브라우저가 꺼져 있으면 자동으로 실행하고 확장 연결을 대기 (자동 실행 시 백그라운드 스로틀링 해제 플래그 옵션 지원)
- **안전장치**:
  - `type="password"` / `autocomplete="password"` 입력 차단 및 스냅샷 값 `[REDACTED]` 마스킹
  - 결제·주문·제출·삭제 등 민감 키워드 요소 클릭(또는 해당 요소에서 `Enter`) 시 `needs_confirmation: true` 반환 (확인 후 `confirm=true`로 재호출)
  - URL 이동·새 탭·새 창·북마크 열기는 `http://`·`https://` 스킴만 허용 (`javascript:`, `file:`, `data:` 차단)

---

## 프로젝트 구조

```text
├── extension/              # Chrome Manifest V3 확장 프로그램 (v0.4.0)
│   ├── manifest.json       # tabs, scripting, alarms, bookmarks 권한
│   ├── background.js       # ws://127.0.0.1:8765 연결, 창/탭/북마크 제어 및 tab_id 지정 중계
│   └── content.js          # 경량 스냅샷 추출, 리치 에디터 입력/키 이벤트 및 안전장치
├── bridge/                 # Python 로컬 WebSocket + MCP 서버
│   ├── server.py           # MCP 툴 12개 노출, 브라우저 자동 실행 + WebSocket 서버
│   └── requirements.txt    # mcp, websockets
├── .gitignore
└── README.md
```

---

## 설치 및 적용 방법

### 1. PC용 삼성 인터넷에 확장 프로그램 로드

1. PC용 삼성 인터넷 주소창에 `internet://extensions` (또는 `chrome://extensions`) 입력
2. 우측 상단 **개발자 모드** 활성화
3. **압축 해제된 추가 기능 불러오기(Load unpacked)** 클릭
4. 이 저장소의 `extension/` 폴더 선택

> 확장 프로그램 파일을 수정·업데이트한 뒤에는 `internet://extensions`에서 **새로고침(Reload)**을 눌러야 변경 사항(권한·스크립트)이 반영됩니다.

### 2. Python 의존성 설치

Python 3.10 이상이 필요합니다. `mcp` 1.x(`FastMCP`)와 2.x(`MCPServer`)를 모두 지원합니다.

```powershell
cd bridge
pip install -r requirements.txt
```

가상환경(`.venv`)을 사용하려면:

```powershell
cd bridge
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt
```

*(Windows PowerShell 실행 정책 때문에 `Activate.ps1`이 막혀 있어도 위처럼 `pip.exe` / `python.exe`를 직접 호출하면 문제없이 동작합니다.)*

수동 동작 확인 (정상 시 `ws://127.0.0.1:8765` 대기 및 stdio MCP 모드 진입):

```powershell
python server.py
```

### 3. Google Antigravity MCP 등록

`~/.gemini/config/mcp_config.json`에 아래 항목을 추가합니다. Antigravity가 `server.py`를 직접 실행하므로 터미널에서 서버를 따로 켜 둘 필요가 없습니다.

```json
{
  "mcpServers": {
    "samsung-browser-bridge": {
      "command": "python",
      "args": [
        "C:\\path\\to\\samsung-browser-ai-bridge\\bridge\\server.py"
      ]
    }
  }
}
```

- `python`이 PATH에 없거나 가상환경을 쓰는 경우 `command`에 Python 실행 파일의 절대 경로를 지정하세요.
- `server.py` 수정 후에는 Antigravity 앱의 **플러그인 > 설치됨 > MCP 서버**에서 `samsung-browser-bridge`를 새로고침/재시작하거나 앱을 재실행하면 새 툴이 반영됩니다.

---

## 환경변수 (선택)

`mcp_config.json`의 `env` 블록으로 동작을 조정할 수 있습니다.

| 변수 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `BRIDGE_HOST` | `127.0.0.1` | 로컬 WebSocket 바인딩 주소 |
| `BRIDGE_PORT` | `8765` | 로컬 WebSocket 포트 (`extension/background.js`의 `WS_URL`과 일치해야 함) |
| `BROWSER_PATH` | 자동 탐색 | 자동 실행할 Chromium 브라우저 `.exe` 직접 경로 지정 (`SAMSUNG_BROWSER_PATH`도 호환) |
| `BRIDGE_DISABLE_BG_THROTTLING` | `1` | 브릿지 자동 실행 시 백그라운드 스로틀링 해제 플래그 전달 (`0`으로 끄기) |

### 백그라운드 스로틀링 해제 참고
- 자동 실행 시 아래 Chromium 플래그를 함께 전달합니다:
  - `--disable-background-timer-throttling`
  - `--disable-renderer-backgrounding`
  - `--disable-backgrounding-occluded-windows`
- 이미 실행 중인 브라우저에는 적용되지 않으며, 브라우저 프로세스를 완전히 종료하면 해제됩니다.
- 모든 창·모든 탭에 적용되므로 배터리/CPU 절약이 필요하면 `BRIDGE_DISABLE_BG_THROTTLING=0`으로 끌 수 있습니다.

---

## 호환성 (다른 브라우저 / 다른 AI 클라이언트)

### Chromium 기반 다른 브라우저
- 표준 Manifest V3 `chrome.*` API만 사용하므로 **Chrome, Edge, Brave, Naver Whale** 등 대부분의 Chromium 브라우저에서 코드 수정 없이 동작합니다.
- 각 브라우저의 확장 관리 페이지(`chrome://extensions`, `edge://extensions`, `whale://extensions` 등)에서 개발자 모드로 `extension/` 폴더를 로드하면 됩니다.
- 자동 실행 탐색 순서: `BROWSER_PATH` (또는 `SAMSUNG_BROWSER_PATH`) → Samsung Internet → Google Chrome → Microsoft Edge → Brave → Naver Whale.
- 여러 브라우저에 동시에 확장을 켜 두면 WebSocket 연결 1개만 유지되므로 **마지막에 연결된 브라우저**가 제어 대상이 됩니다.

### MCP를 지원하는 다른 AI 클라이언트
- 표준 **MCP stdio**와 공식 Python `mcp` SDK(`1.x`/`2.x` 호환)만 사용하므로 **Claude Desktop, Cursor, Windsurf, Cline, Gemini CLI** 등에서도 동일하게 연결할 수 있습니다.
- 각 클라이언트의 MCP 설정 파일에 같은 `command` / `args`를 등록하면 됩니다.
- 두 AI 클라이언트를 **동시에** 실행하면 `127.0.0.1:8765` 포트 충돌이 나므로, 한 번에 하나만 사용하거나 각자 다른 `BRIDGE_PORT`와 `extension/background.js`의 `WS_URL`을 지정해야 합니다.

---

## 노출되는 MCP 툴 (12개)

| 툴 | 설명 |
| :--- | :--- |
| `get_page_snapshot(tab_id=None)` | 대상 탭(기본: 활성 탭, `tab_id` 지정 시 백그라운드 탭)의 가시 텍스트와 상호작용 요소(`e1`, `e2`...) 경량 JSON 반환 |
| `click_element(id, confirm=False, tab_id=None)` | 요소 클릭 (민감 버튼은 확인 필요 플래그 반환) |
| `type_text(id, text, append=False, press_enter=False, tab_id=None)` | 텍스트 입력 (`id=""` / `"active"`로 포커스된 요소 입력, 리치 에디터 `insertText` 지원, 비밀번호 차단) |
| `press_key(key, id="", modifiers=None, confirm=False, tab_id=None)` | 키보드 이벤트 전송 (`Enter`, `Escape`, `Tab`, `Backspace`, 방향키 + `Control`/`Shift`/`Alt`/`Meta`) |
| `launch_browser(url="")` | 삼성 인터넷이 꺼져 있으면 자동 실행 후 연결 대기 (선택적으로 URL 오픈) |
| `navigate(url, wait_until_loaded=True, tab_id=None)` | 현재 탭(또는 `tab_id`)을 `http`/`https` URL로 이동 |
| `open_new_tab(url="", active=True, window_id=None, wait_until_loaded=True)` | 새 탭 생성 (`active=False`로 백그라운드 탭 생성) |
| `open_new_window(url="", focused=True, state="normal", wait_until_loaded=True)` | 별도 새 창 생성 (`normal` / `minimized` / `maximized`) |
| `list_tabs(window_id=None)` | 열린 탭 목록 조회 (`tab_id`, `window_id`, `active`, `title`, `url`) |
| `close_tab(tab_id)` | 지정 `tab_id` 탭 닫기 |
| `get_bookmarks(query="", limit=100)` | 북마크 목록 조회 및 키워드 검색 |
| `open_bookmark(bookmark_id="", query="", new_tab=False, active=True, tab_id=None, wait_until_loaded=True)` | 북마크 ID 또는 검색어로 접속 (중복 시 후보 목록 반환) |

---

## 사용 예시

Antigravity 대화에서 아래처럼 요청하면 됩니다.

- `"현재 탭 읽고 요약해줘"`
- `"새 탭 백그라운드로 열어서 네이버 메일 최근 메일 확인해줘"`
- `"최소화된 새 창으로 Notion 열어줘"`
- `"북마크에서 GitHub 관련 항목 찾아줘"`
- `"유튜브에서 C++ 강의 검색해서 틀어줘"`

---

## 문제 해결

- **`ERR_CONNECTION_REFUSED` 오류**: 아직 `server.py`가 실행되지 않은 상태입니다. Antigravity에서 `samsung-browser-bridge` MCP가 연결되었는지 확인한 뒤 확장 오류 로그를 지우면 자동 재연결됩니다.
- **새 툴이 안 보임**: `extension/` 변경 시 `internet://extensions` 새로고침, `bridge/server.py` 변경 시 Antigravity의 MCP 서버 재시작(또는 앱 재실행)이 필요합니다.
- **최소화 창에서 Notion 등 SPA 본문이 비어 있음**: Chromium의 창 절전 때문입니다. 브라우저를 완전히 종료한 뒤 브릿지가 자동 실행하도록 하거나(`BRIDGE_DISABLE_BG_THROTTLING=1`), 창을 최소화 대신 포커스만 해제(`focused=False`)한 일반 창으로 열어 주세요.
