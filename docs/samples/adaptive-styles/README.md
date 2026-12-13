# 동일 Markdown 적응형 스타일 비교

`shared-body.md` 하나를 12개 프로필과 결합해 Markdown과 standalone HTML을 생성하는 비교 세트입니다. 프로필 resolver가 전체 본문을 분석해 긴 문서의 목차·깊이를 자동 보강하며, 각 프로필의 signature asset이 같은 섹션을 서로 다른 목적에 맞게 강조합니다.

## 생성

```powershell
node scripts/generate-adaptive-style-comparison.mjs
```

생성 결과:

- `generated/*.md`: frontmatter만 다르고 본문은 동일한 12개 Markdown
- `generated/*.html`: 각 Markdown의 standalone HTML
- `generated/manifest.json`: 본문 SHA-256과 적용 클래스
- `gallery.html`: 12개 결과를 같은 화면 폭에서 나란히 확인하는 갤러리

`manifest.json`에는 preset 원본, 최종 frontmatter, 분석 결과, 자동 adaptation과 profile signature가 모두 기록됩니다.

## 검증 원칙

모든 생성 Markdown에서 frontmatter 이후 본문의 SHA-256이 같아야 합니다. 시각 검증은 데스크톱과 모바일 폭에서 가로 넘침, 표·코드 폭, 목차 정렬, 본문 측정 폭과 제목 계층을 확인합니다.
