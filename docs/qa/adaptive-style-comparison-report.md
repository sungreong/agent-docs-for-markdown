# 동일 Markdown 12개 스타일 비교 보고서

Date: 2026-10-31  
Body SHA-256: `3fdddc32e245101732f1ee02c666e04cc14a4c9bd1c34b394eca7da6e7762d0e`  
Browser audit: Chrome, 1280×900 and 390×844  
Result: **PASS 12 / REVIEW 0 / BLOCK 0**

## 무엇을 비교했는가

`shared-body.md`의 본문을 바이트 단위로 유지하고 12개 프로필만 바꿨다. 공통 본문은 18개 제목, 3단계 제목, 긴 문단, 인용문, 목록, 표, 긴 식별자, JavaScript와 YAML 코드 블록을 포함한다.

프로필 preset을 그대로 복사하지 않고 resolver가 전체 본문을 분석해 목차와 깊이를 조정한다. 따라서 짧은 피치나 회의 문서용 기본값도 긴 본문에서는 탐색 가능한 형태로 바뀐다.

## 프로필별 결과

| 프로필 | 판정 | Signature | 실제 결과 |
| --- | --- | --- | --- |
| `technical-reference` | PASS | Blueprint map | reader 폭, 18/18 목차, 구현 근거 강조 |
| `code-review` | PASS | Risk ledger | 제한된 본문 폭, 위험·우선순위 강조 |
| `research-review` | PASS | Evidence map | reader 폭, 출처·비교 표현 강조 |
| `product-review` | PASS | Tradeoff lens | reader 폭, 비교 면 강조 |
| `executive-report` | PASS | Decision first | 본문 폭 제한, 18/18 자동 보강 목차 |
| `data-analysis` | PASS | Metric grid | 숫자 정렬, 넓은 표와 제한된 본문 폭 |
| `tutorial` | PASS | Guided steps | 단계 흐름과 실행 순서 강조 |
| `editorial-blog` | PASS | Reading arc | 긴 호흡과 도입 인용문 강조 |
| `incident-postmortem` | PASS | Incident rail | 타임라인과 위험 신호 강조 |
| `decision-record` | PASS | Decision frame | 대안 비교, 18/18 자동 보강 목차 |
| `proposal-pitch` | PASS | Persuasion arc | 문제·해결 강조, 긴 문서에서는 목차 자동 활성화 |
| `meeting-brief` | PASS | Action board | 실행 항목 강조, 긴 문서에서는 목차 자동 활성화 |

## 자동 적응 규칙

- 제목이 12개를 넘으면 명시적 사용자 설정이 없는 한 `toc: true`로 보강한다.
- 실제 최대 제목 깊이에 맞춰 최대 3까지 `tocDepth`를 올린다.
- `clean`과 `flat`도 본문은 `76ch`로 제한하고 표·코드·타임라인은 넓은 면을 유지한다.
- 프로필 ID를 `profile-<id>` 루트 클래스로 내보내 signature asset을 CSS와 연결한다.
- H3 이하 중첩 섹션은 또 하나의 카드가 아니라 부모 안의 구분선형 subsection으로 표현한다.
- 문장 안의 코드 토큰은 큰 pill 대신 작은 저강도 라벨로 표현한다.

## 테스트 중 발견하고 수정한 실제 결함

초기 감사에서 모든 `reader` 프로필이 390px 모바일 화면에서 12px 가로로 넘쳤다. 원인은 `width: 100%`인 인용문에 패딩과 왼쪽 테두리가 content-box 바깥으로 추가된 것이었다. 이후 사용자 화면에서 H3 섹션이 부모 카드 안에 다시 카드로 표시되는 이중 박스 문제도 확인했다.

다음 요소에 `box-sizing: border-box`를 적용하고 12개 HTML을 다시 생성했다.

- `.md-list`
- `.md-blockquote`
- `.md-callout`
- 중첩 `.md-section.level-3+`의 독립 카드 테두리와 배경 제거

수정 후 결과:

- 12/12 데스크톱 페이지 가로 넘침 없음
- 12/12 모바일 페이지 가로 넘침 없음
- 12/12 프로필 목차가 전체 18개 제목을 포함
- 12/12 flat 목차 시작선 정렬
- 12/12 중첩 subsection의 왼쪽 카드 테두리와 둥근 모서리 없음
- 본문 대비 최저값 4.5:1 이상
- 표와 코드는 좁은 화면에서 내부 스크롤로 보존
- 본문 내용 SHA-256 12/12 동일

## 산출물

- 비교 갤러리: `docs/samples/adaptive-styles/gallery.html`
- 공통 본문: `docs/samples/adaptive-styles/shared-body.md`
- 12개 Markdown/HTML: `docs/samples/adaptive-styles/generated/`
- 브라우저 원시 측정값: `docs/qa/adaptive-style-browser-metrics.json`

## 재현 명령

```powershell
node scripts/generate-adaptive-style-comparison.mjs
npm run test:adaptive-style-matrix
npm run test:adaptive-style-browser-audit

# 로컬 서버를 실행한 뒤 Chrome/Edge 실측
node --experimental-websocket scripts/audit-adaptive-style-comparison.mjs http://127.0.0.1:8766
```
