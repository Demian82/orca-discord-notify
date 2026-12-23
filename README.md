# Discord Notify (Orca 플러그인)

Orca 안에서 돌아가는 에이전트(Claude, Codex, Antigravity 등)가 **입력·확인을 기다리거나**
**작업을 마치면** Discord 채널로 메시지를 보냅니다. 휴대폰 Discord 앱이 그 메시지를 푸시로 띄웁니다.

에이전트마다 훅을 따로 걸지 않습니다. Orca가 이미 모든 에이전트 상태를 자기 훅으로 수집하고
있으므로, 이 플러그인은 Orca의 `agent.status.changed` 이벤트만 듣습니다.

## 언제 보내나

| 상태 변화 | 메시지 |
| --- | --- |
| 작업 중 → 확인·입력 대기 (`blocked`/`waiting`) | 🟠 입력·확인 필요 |
| 작업 중 → 완료 (`done`, 성공) | ✅ 작업 완료 (1분 이상이면 걸린 시간) |
| 작업 중 → 완료 (`done`, 실패) | ❌ 실패로 끝남 |

보내지 않는 경우:

- 사용자가 취소하거나 중단한 작업
- 설정한 최소 시간(기본 30초)보다 짧은 작업
- 3초 안에 다시 작업 중으로 바뀐 상태
- Orca를 켰을 때 처음 보이는 상태
- "PC를 쓰지 않은 지 N분" 설정을 켰는데 PC를 그보다 최근에 쓴 경우

## 설정 (Orca 설정 → 플러그인 → Discord Notify)

- **Discord 웹훅 URL**: 붙여 넣으면 플러그인 전용 암호화 저장소로 옮기고 칸을 비웁니다.
  연결되면 채널에 확인 메시지가 옵니다.
- 알림 켜기, 입력·확인 알림, 완료 알림
- 완료 알림 최소 작업 시간(초), PC 미사용 시간(분, 0이면 항상)
- 세션 제목 포함: 터미널 제목(대개 작업 요약)이 Discord 서버에 남습니다.

상태 표시줄의 🔔 Discord 항목을 누르면 알림을 켜고 끕니다. 명령 팔레트에서는
"Discord 알림: 테스트 메시지 보내기"와 "Discord 알림: 저장된 웹훅 지우기"를 쓸 수 있습니다.

## 개발

```sh
orca plugin test . --json             # 단위 테스트
npx -p typescript@5 tsc -p . --noEmit # 타입 검사
orca plugin validate . --json
orca plugin logs local.discord-notify # 상태 변화 로그 ([status] ...)와 전송 오류
```
