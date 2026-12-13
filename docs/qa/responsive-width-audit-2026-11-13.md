---
title: "HTML 폭 변경 및 문서 유형별 반응형 검증"
styleProfile: technical-reference
theme: report
intent: reference
appearance: reader
appearanceFont: noto-kr
viewerChrome: minimal
toc: true
tocStyle: flat
---

# HTML 폭 변경 및 문서 유형별 반응형 검증

작성일: 2026-11-13 · 수정 버전: 0.1.74

## 결과

**전체 41개 브라우저 시나리오가 통과했다.** 현재 제공되는 12개 writer 프로필을 standalone·blog-embed 두 출력으로 생성하고, 기술 블로그 구성요소 fixture를 추가하여 총 26개 출력에서 247회 레이아웃을 측정했다. 사용자가 요청한 화면 축소·확대 대응을 중심으로 검증했으며, 모든 티스토리 스킨이나 임의 작성 HTML을 보증하는 결과는 아니다.

이전 검증은 고정된 모바일/데스크톱 폭 또는 단방향 축소에 치우쳐 있었다. 이번에는 동일 페이지를 유지하며 폭을 왕복 변경하고, 창과 게시글 컨테이너의 폭을 별도로 바꾸며, CSS-only 동작까지 확인했다.

## 발견한 문제와 수정

| 심각도 | 문제 | 재현·영향 | 수정 |
| --- | --- | --- | --- |
| P1 | standalone 보기의 단방향 자동 전환 | 1600 → 390 → 1600px에서 Stack 상태가 남음 | `adaptModeToViewport()`가 양방향 전환, 수동 선택은 별도 보존 |
| P1 | VS Code auto 보기의 넓은 화면 복귀 누락 | 1600 → 800 → 1600px에서 Stack 유지 | bridge의 `shouldStack()` 결과를 양방향 적용 |
| P1 | 두 반응형 제어기의 경합 | standalone 680px와 bridge 980/1400px 기준이 따로 동작 | `agentDocsSetViewMode` 이벤트로 preview가 모드 정책을 관리 |
| P1 | 주석 앞 CSS at-rule 오분류 | `.mps-embed-root /* … */ @media …` 형태의 잘못된 CSS가 생성되어 반응형 규칙 무효화 | `scopeCssText()`가 분류 전에 주석을 제외하고 at-rule 본문을 재귀 스코프 처리 |
| P2 | 블로그 규칙이 viewport 기준 | 창은 넓고 본문은 360px인 경우 일부 다단·폰트 규칙 부적용 | blog-embed의 width media query를 `mps-embed` container query로 변환 |
| P2 | 커버 크기의 vw 의존 | 같은 본문 폭이어도 창 크기에 따라 커버 폰트·여백 달라짐 | 블로그 커버 폰트·패딩에 `cqi` 적용 |
| P2 | 이미지/설명 다단 축소 누락 | 좁은 화면에 두 열 유지 | `.half-bleed-grid`를 좁은 화면에서 단일 열로 전환 |
| P2 | 대조 문단 폭에 padding이 추가됨 | 기술 블로그 fixture의 문단이 root 우측으로 약 32px 넘침 | 대조 영역 자식에 `box-sizing: border-box`, `min-width: 0` |
| P1 | 작은 화면의 Style 버튼이 목차 summary를 덮음 | 대표 화면 육안 검토에서 발견, 목차 버튼 hit-test 검증 추가 | 좁은 standalone에서 Style 메뉴를 문서 시작부의 정상 흐름에 배치 |

본문의 읽기 최대 폭은 유지한다. 화면이 넓다고 긴 문장을 무제한으로 늘이지는 않지만, 문서 영역·표·코드·목차·다단 배치는 실제 가용 폭을 다시 사용하도록 한다.

## 유형별 확인 결과

각 프로필의 실제 공통 비교 Markdown과 frontmatter를 사용해 새 HTML을 생성했다. 기존 생성 HTML을 그대로 재검사한 결과가 아니다.

| 프로필 | standalone 왕복 | blog-embed 왕복·컨테이너 | 스크립트 제거 후 컨테이너 |
| --- | --- | --- | --- |
| technical-reference | PASS | PASS | PASS |
| code-review | PASS | PASS | PASS |
| research-review | PASS | PASS | PASS |
| product-review | PASS | PASS | PASS |
| executive-report | PASS | PASS | PASS |
| data-analysis | PASS | PASS | PASS |
| tutorial | PASS | PASS | PASS |
| editorial-blog | PASS | PASS | PASS |
| incident-postmortem | PASS | PASS | PASS |
| decision-record | PASS | PASS | PASS |
| proposal-pitch | PASS | PASS | PASS |
| meeting-brief | PASS | PASS | PASS |
| 기술 블로그 구성요소 fixture | PASS | PASS | PASS |

`tech blog`는 별도 이름의 기본 프로필이 아니므로 technical-reference·editorial-blog·tutorial과 기술 블로그 fixture로 검증했다. fixture에는 긴 한글 커버, 인용문, 일반 문단, 2단 비교, 지표, 대조 문단, 이미지/설명 배치를 포함했다. 공통 본문에는 목차, 표, 코드, 긴 문단, 목록과 하위 제목이 포함된다.

## 폭과 상태 전환

- 문서 폭: **1440 → 390 → 1440 → 768 → 320 → 1280 CSS px**.
- 블로그 본문 폭: viewport 1440px에서 **360 → 1100 → 360 → 1100px**.
- 스크립트 제거: 본문 컨테이너 **360 → 1100 → 360px**.
- standalone 자동 모드: **1600 → 390 → 1600px**, 수동 Stack 유지 확인.
- VS Code preview: auto/slides/stack 설정별 **1600 → 800 또는 390 → 1600px**, 수동 선택 유지 확인.
- 목차 표시 경계: **979/980px**.
- 기존 680~979px 슬라이드 모드, 초기 heading URL, 목차 링크, Fit, minimal/hidden chrome, 좁은 폭의 긴 한글도 회귀 검사했다.

검사 항목은 문서 가로 넘침, 문단·인용문·목록·표/코드 wrapper의 root 이탈, 문서 폭 재확장, 이전 넓은 화면과 동일한 폭 복원, 좁은 컨테이너의 단일 열, 재확장 시 원래 열 수 복원이다. 표와 코드 내부 스크롤은 허용하고 페이지 전체의 가로 넘침과 구분한다.

좁은 화면의 목차 summary는 `elementFromPoint()`로 실제 클릭 위치를 확인한다. DOM에 summary가 있다는 이유만으로 통과시키지 않는다. Style 메뉴 높이와 목차 높이를 Fit 계산에 포함하고, Stack 문서 하단에는 고정 도구를 위한 읽기 여백을 둔다.

## 화면 검토와 증거

대표 technical-reference, editorial-blog, 기술 블로그 fixture의 390/1440px 화면 12장을 저장했다. 기술 블로그의 blog 출력과 technical-reference의 standalone 출력, editorial-blog의 blog 출력은 실제 이미지를 열어 확인했다. 이 과정에서 자동 레이아웃 검사만으로 놓쳤던 Style/목차 summary 겹침을 발견하고 수정했다.

- 브라우저 검사: `test/responsive-outline-browser-guard.mjs`
- 측정값: `.mps/tistory-sidebar-analysis/responsive-type-matrix.json`
- 화면: `.mps/tistory-sidebar-analysis/responsive-screenshots/`
- 생성 소스: `docs/samples/adaptive-styles/generated/*.md`
- 별도 구성요소 fixture: 브라우저 guard의 `componentMd`

## 변경 위치

| 파일 | 주요 변경 |
| --- | --- |
| `public/core/export-standalone.js` | CSS 스코프 분류, blog container query, 커버 크기, 양방향 모드, Style 메뉴 정상 흐름, 가용 높이 |
| `public/document.css` | 좁은 이미지/설명 레이아웃과 대조 문단 box model |
| `vscode-extension/src/webview/previewEnhancements.ts` | 모드 정책 제어, auto 복귀, 가용 높이 정합성 |
| `test/responsive-outline-browser-guard.mjs` | 전체 유형·왕복·CSS-only·hit-test·화면 증거 |
| `test/blog-embed-export-guard.mjs` | 주석 뒤 at-rule 회귀, container query, cqi 출력 검사 |
| shared writer 및 extension 복사본 | 수정 renderer/CSS 동기화 |
| extension manifest·lockfile·CHANGELOG | 버전 0.1.74 및 변경 설명 |

## 검증 명령과 패키지

- `REQUIRE_BROWSER=1 npm run test:responsive-outline`: PASS, 41개 시나리오.
- blog export guard, TOC style guard: PASS.
- adaptive render, 12-profile 동일 본문 matrix: PASS.
- writer profiles, portable skill pack·복사본 guard: PASS.
- `npm --prefix vscode-extension run package:vsix -- --out markdown-agent-docs-0.1.74.vsix`: PASS. 번들 동기화·CLI smoke·source graph runtime/idle smoke·TypeScript·file-browser idle smoke 포함.
- VSIX ZIP 무결성 및 7개 주요 원본/복사본 일치: PASS.
- 설치된 0.1.74의 실제 스킬 내보내기/업데이트 코드: PASS. 선택창은 테스트 어댑터로 대체하고 ZIP 생성·파일 복사·교체·CLI 실행은 실제 설치본으로 수행했다.
- 새 스킬 ZIP 115개 파일이 설치본과 일치하고, 압축 해제한 writer의 두 출력이 복사 설치본과 byte-identical: PASS.
- 5개 에이전트 폴더로의 격리 설치와 예전 renderer 덮어쓰기, 10회 HTML 변환: PASS. 실제 workspace 스킬은 덮어쓰지 않았다.

VSIX: `vscode-extension/markdown-agent-docs-0.1.74.vsix`, 3,976,855 bytes, SHA-256 `a412369d4b490d826fa17128e82fba97da4d788cbf795db4c85227b170079f84`.

VS Code 0.1.74 설치 완료. 열려 있는 창은 `Developer: Reload Window` 후 새 extension host로 테스트한다. 기존에 복사한 workspace 스킬 및 이미 내보낸 HTML은 자동 갱신되지 않는다. Bundled Shared의 최신 writer를 설치/업데이트한 뒤 HTML을 다시 생성해야 하며, 티스토리에는 새 blog-embed HTML을 반영해야 한다.

## 감사 범위와 남은 확인

이번 감사는 반응형 동작에 집중했다. 반응형 항목은 내부 기준 **3/4**로 평가한다. 전체 유형의 왕복·컨테이너·CSS-only 검사는 통과했지만 실제 게시물과 실기기까지 확인한 4/4 상태는 아니다. 접근성은 기존 hit-test·터치 영역·목차 상태 검사를 포함했고, 성능·테마 대비·시각 스타일 전반의 종합 점수는 산정하지 않았다. 제한된 결과로 전체 WCAG 또는 모든 디자인 품질을 인증하지 않는다.

실제 티스토리 게시글 URL과 원본 HTML은 제공되지 않았다. 따라서 첨부 게시글의 특정 스킨·광고·외부 CSS와의 충돌은 직접 검증하지 못했다. Android/iOS 실기기, 브라우저 실제 200% 확대, CMS가 details 또는 style 자체를 제거하는 경우도 별도 현장 확인이 필요하다. 서로 같은 HTML을 여러 번 붙여 생기는 중복 ID의 무스크립트 앵커 제한은 기존 보고서에 남아 있다.

전체 저장소 품질 harness는 저장소 정책 미설정으로 REVIEW를 반환한 이력이 있으며, 이번 반응형 PASS는 위의 구체적 테스트 범위에 한정한다. 외부 게시글 수정, Marketplace 게시, 커밋·푸시는 수행하지 않았다.
