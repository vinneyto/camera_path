# Пакеты frontend и типизированные слоты

Все пакеты находятся в одном репозитории и подключаются через npm workspaces.
Точка входа Next/Vercel остаётся в `frontend/src/app`; приложение живёт в `apps/host`.

## Зависимости и владение

| Пакет             | Ответственность                                                                      | Допустимые внутренние зависимости                                |
| ----------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `types`           | DTO Orval, типы редактора, траектории и UI                                           | Нет                                                              |
| `store`           | Vanilla Zustand store, selectors и контекст текущего project/asset                   | `types`                                                          |
| `api`             | HTTP-клиент, сессия, preferences, query hooks и ключи React Query                    | `types`, `store` для текущего ID                                 |
| `actions`         | Синхронные изменения Zustand и серверные mutations с invalidation и бизнес-эффектами | `store`, `api`, `types`, `trajectory-math`                       |
| `ui-kit`          | Общие визуальные компоненты, тема и editable-контекст                                | `types`                                                          |
| `trajectory-math` | Чистая математика траектории                                                         | `types`                                                          |
| `scene-runtime`   | Общие renderer adapters, viewport services, picking и R3F pose context               | `store`, `types`, `ui-kit`, `trajectory-math`, `render-pipeline` |
| `render-pipeline` | R3F Canvas, RenderPipeline, provider слоёв/эффектов и правила picking                | Нет                                                              |
| `commands`        | Панель команд, provider, компонент `Command` и типы команд                           | Нет                                                              |
| `slots`           | Общий интерфейс optional slots и простой React-монтаж                                | Нет                                                              |
| `features/*`      | Компоненты и приватное поведение одной фичи                                          | Общие пакеты; другие фичи и host запрещены                       |
| `apps/host`       | Providers, маршруты, layout и контейнеры слотов                                      | Общие пакеты и объекты слотов фич                                |

Хост создаёт `QueryClient`, а для каждого открытого проекта — отдельные `createEditorStore()`
и `createEditorActions(store)`. Они передаются обычным React providers. Zustand хранит
camera mode, playback, active tool, pending cloud, единые hovered/selected object IDs и текст
черновика чата (`chatComposer`). Клики по якорям добавляют упоминания через общие actions,
не меняя selection; смена выбранной модели добавляет её `@name`.
Данные сервера остаются в React Query; фичи читают их через API hooks, без второй копии в Zustand.
API provider сессии и preferences и provider темы монтируются на уровне приложения.

Фичи экспортируют один объект `slots`, проверенный через `satisfies FeatureSlots`. Он содержит
готовые React-компоненты без обязательных props. Каждый компонент сам вызывает
`useEditorStore`, `useEditorActions`, конкретные API/action hooks и `useTheme`. Он владеет
pending/error UI и приватными взаимодействиями. Внутри пакета его компоненты могут обмениваться
обычными props; ограничение относится к публичной границе host → feature.

## Фичи и места подключения

Общий пакет `@camera-path/slots` содержит `FeatureSlots`, `SlotName`, `SlotProvider` и `Slot`.
Интерфейс задаёт известные хосту секции и слоты; все поля, включая вложенные, опциональны.
Фича описывает только те места, которые использует. Например, entrypoint depth-of-field:

```tsx
export const slots = {
  project: { scene: [DepthOfFieldScene], commands: [AddDepthOfFieldCommand] },
  timeline: {
    tracks: [DepthOfFieldTimeline],
  },
} as const satisfies FeatureSlots;
```

Хост импортирует объекты в `apps/host/src/composition/feature-slots.ts` и передаёт массив в
`<SlotProvider features={featureSlots}>`. Его layout содержит только типизированные контейнеры:
`<Slot name="project.scene" />`, `<Slot name="settings.graphics" />`,
`<Slot name="dashboard.content" />` и аналогичные. Конкретные компоненты остаются приватными.
Для новой фичи достаточно добавить её объект в каталог; править каждый контейнер не требуется.
Опечатки в именах и компоненты с обязательными props отклоняются TypeScript.

Порядок компонентов внутри каждого слота: сначала порядок фич в статическом каталоге,
затем порядок компонентов в массиве самой фичи. Каталог не меняется в течение жизни приложения.
Пустые/необъявленные слоты ничего не рендерят. `Slot` не добавляет DOM/Three.js-обёрток;
mount/cleanup выполняет React. Данные и действия не передаются через объект слотов.
Манифестов, IDs, прав, request dispatcher, register/activate и динамического реестра фич нет.

| Контейнер хоста              | Компоненты фич                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Страница проектов            | `ProjectsContent`                                                                                                   |
| Страница библиотеки / модели | `LibraryContent`, `LibraryDetails`                                                                                  |
| Боковая панель / профиль     | `ThemeToggle`, `ProfileControl`                                                                                     |
| Profile & settings           | `ProfileControl`, `AccentColorSettings`, `RendererSettings`, `DesktopCommentReframeSettings`, `GridSettings`        |
| Project root                 | `PlaybackLoop`                                                                                                      |
| Project header status        | `AnchorStatus`, `TrajectoryStatus`                                                                                  |
| Command palette              | `AddCloudCommand`, `RemoveCloudCommand`, `AddDepthOfFieldCommand`, `AddLidarCommand`                                |
| Project sidebar              | `ChatSidebar`                                                                                                       |
| Canvas scene                 | `CameraViewScene`, `SceneGrid`, `SceneModels`, `AnchorsScene`, `TrajectoryScene`, `DepthOfFieldScene`, `LidarScene` |
| Scene hints / toolbar        | `AnchorHint`, `CloudPlacementHint`, `CameraViewToolbar`                                                             |
| Timeline controls            | `PlaybackControls`                                                                                                  |
| Timeline tracks              | `SpeedTimeline`, `CameraAimTimeline`, `CameraOrientationTimeline`, `DepthOfFieldTimeline`, `LidarTimeline`          |

Общий `AppShell` находится в host и монтируется один раз под providers приложения.
На широких экранах он содержит боковую навигацию шириной 48 px и прокручиваемую карточку контента.
При ширине меньше 768 px панель скрыта: общая навигация открывается выпадающим меню
из верхней строки, а контент занимает всю ширину. Меню закрывается при переходе
между страницами, по Escape, клику снаружи и при переключении на широкий экран.
`navigation.controls` предоставляет переключатель темы, `profile.account` — вход/выход
и текущий аккаунт. В диалоге профиля host показывает один из разделов: Profile
(`profile.account`), Appearance (`settings.appearance`), Graphics (`settings.graphics`)
или Editor (`settings.editor`). Для подтверждённой сессии редактора доступен раздел Agent provider
(`settings.agentProvider`) с настройками агента комментариев для всей установки.
Этот раздел выгружается при выходе из него, чтобы не сохранять введённый API-ключ в браузере.
Страница авторизации CLI отдельно использует `profile.account`.
Контейнеры слотов остаются в host; фичи не монтируют другие фичи.
Страницы используют высоту карточки (`h-full`), а canvas и оверлеи измеряют свою область,
без ручного вычитания ширины навигации из размеров окна.

В `apps/host/src/ui/scene-editor/ui/scene-contents.tsx`:

```tsx
<TrajectoryPoseProvider trajectory={trajectory}>
  <Slot name="project.scene" />
</TrajectoryPoseProvider>
```

Provider — общая инфраструктура. Фичи не получают `trajectory` и callbacks через props.
`trajectory-panel-slot.tsx` содержит контейнеры `timeline.controls` и `timeline.tracks`; хост по-прежнему владеет общим layout и условиями отображения панелей.
Фичи импортируют из slots-пакета только типы и не монтируют компоненты других фич.

## Самостоятельные страницы фич

Родные страницы Projects, Library и редактор остаются у host и используют свои
существующие слоты. Дополнительно фича может объявить самостоятельные страницы
в том же публичном объекте:

```tsx
import type { FeatureSlots } from "@camera-path/slots";
import { Info } from "lucide-react";
import { ExamplePage } from "./ui/example-page";

export const slots = {
  pages: [
    {
      path: "/tools/example",
      label: "Example",
      icon: Info,
      component: ExamplePage,
    },
  ],
} as const satisfies FeatureSlots;
```

`pages` опционален и может сочетаться с родными слотами. `component` — готовый
компонент без обязательных props, `icon` принимает стандартные SVG props. Фича
владеет содержимым страницы; host добавляет её пункт в боковую панель и мобильное
меню, показывает активный пункт и обеспечивает общий layout/providers.
После обычного подключения объекта фичи в каталог отдельные кнопки и Next-файлы
для её страниц не нужны. Порядок пунктов совпадает с порядком каталога и массива.

Пути — абсолютные статические URL из строчных slug-сегментов, например
`/tools/example`. Общий Next-маршрут `src/app/[...featurePath]/page.tsx`
выбирает объявленную страницу на сервере; неизвестный путь возвращает 404.
Прямые ссылки, обновление и история браузера используют обычную маршрутизацию.
Host отклоняет повторяющиеся пути, пустые подписи и конфликты с родными
пространствами `/projects`, `/library`, `/api`, `/_next`; корень `/` принадлежит Projects.

Entrypoints и каталог содержат статические объявления без `"use client"`, чтобы
один контракт читали сервер и клиент. Компоненты страниц, иконки с hooks и
компоненты родных слотов сохраняют собственную клиентскую границу. `pages` не
является контейнером `<Slot>`; тип `SlotName` включает только родные слоты.

## Команды и жизненный цикл

`@camera-path/commands` — общий пакет приложения, доступный хосту и фичам.
Он владеет типами команд, регистрацией, `CommandsProvider`, поиском и отрисовкой palette.
Он не зависит от host, фич, store или API; получает поведение через callbacks.
Хост монтирует `project.commands` внутри `CommandsProvider`:

```tsx
<CommandsProvider>
  <Slot name="project.commands" />
</CommandsProvider>
```

Одна команда — один файл и один компонент, возвращающий один `Command`.
Один render effect также живёт в отдельном файле вместе с его setup/cleanup.
Не объединяйте вклады в общий компонент: перечисляйте каждую команду в `slots` напрямую.
Например, команда в своём файле:

```tsx
import { Command } from "@camera-path/commands";

function CancelCloudPlacementCommand() {
  const placement = useCloudPlacement();
  return (
    <Command
      id="scene-models.cancel-placement"
      label="Cancel cloud placement"
      onSelect={() => placement.cancel()}
    />
  );
}
```

В `src/index.ts` фича облаков явно перечисляет команды из отдельных файлов:

```tsx
import { AddCloudCommand } from "./commands/add-cloud-command";
import { RemoveCloudCommand } from "./commands/remove-cloud-command";

export const slots = {
  project: { commands: [AddCloudCommand, RemoveCloudCommand] },
} as const satisfies FeatureSlots;
```

`Command` не создаёт DOM: внутри он регистрирует свои props в ближайшем provider.
При изменении props обновляются данные и callbacks, при unmount команда удаляется.
Provider объединяет команды всех фич и рендерит единственный palette. Поиск идёт по
`label`/`searchText`, выбор вызывает `onSelect` или `onSelectItem` для списка `items`.
`disabled` блокирует отдельную команду; `loading`, `error`, `emptyMessage` описывают
загрузку списка, `actionError` показывает ошибку выполнения под palette.

ID уникален внутри provider; используйте префикс фичи. Конфликты отклоняются явно.
Обновления сохраняют порядок смонтированных команд. Реестр локален provider и поддерживает
Strict Mode replay. Фичи управляют API-запросами, доступностью и обработчиками; host не передаёт
им props. Данные команд не хранятся в объекте слотов. Добавление DOF и LiDAR также выполняется через команды: меню «Add effect» удалено.
Lifecycle-хук остаётся деталью пакета
`commands`; фичам не нужно писать свои эффекты регистрации. Это тот же принцип, что у render passes.

## Сцена и жизненный цикл

Фичи могут использовать `useFrame`. Общая pose траекторной камеры вычисляется один раз перед
потребителями с priority `-2`; управление камерой, DOF helper и LiDAR читают её из ref с priority `-1`.
Это обычный R3F context, без собственного планировщика кадров.

`@camera-path/render-pipeline` — общий пакет приложения, независимый от host, фич и renderer adapters.
Он содержит `RenderPipelineCanvas`, `RenderPipelineProvider`, `useRenderPipeline`,
`useOptionalRenderPipeline`, типы регистрации, композитинг, константы слоёв и правила picking.
Внешние зависимости — только React, R3F и Three.js. Хост импортирует Canvas напрямую из пакета;
Canvas создаёт WebGPU renderer и монтирует provider внутри R3F. Старых re-export через
`scene-runtime/three` нет.

Фичи и Gaussian adapter получают сервис через `useRenderPipeline`/`SceneRenderPipeline`:
`registerLayer`, `registerEffect`, `registerAfterRender`, `getOpaqueViewDepth`.
Регистрация возвращает cleanup; владельцы пасов создают и освобождают свои ресурсы.
Provider владеет базовыми scene passes и финальным `RenderPipeline.outputNode`, применяет
зарегистрированные layers/effects в порядке `order` и выполняет рендер через `useFrame` с priority `1`.
Создание/освобождение pipeline и базовых passes остаётся в одном layout effect.
Конкретные Gaussian/LiDAR passes, worker и renderer-specific поведение остаются в `scene-runtime`
и соответствующих адаптерах. Оба адаптера предоставляют `createDepthCapture`: шесть float32
изображений view-Z всей сцены. Общий `SceneDepthLidar` переводит их в угловую текстуру
дальности и инстансы попаданий. Фича передаёт позу и запускает общий update с priority `-1`;
захват не зависит от главного Gaussian pass. Ресурсы сенсора создаются и освобождаются в одном effect,
включая replay Strict Mode и смену разрешения.

Общие viewport services предоставляют поверхность для picking, события OrbitControls,
bounds/framing, request depth, cursor, сообщения и context menu. Облака и сетка публикуют surface
hits, anchors обрабатывает их. Это связь с нейтральным viewport, без импорта реализации другой фичи.
Сервисы не регистрируют фичи и не выбирают, какие компоненты монтировать.

При удалении якоря actions очищают только его hover/selection с `ifCurrentId`.
Удаление траектории очищает её selection/hover и сбрасывает playback. Успешный чат выбирает
построенную траекторию. Scope проекта задаётся provider и проверяется при явном ID.
Ключ страницы по project ID создаёт новый store/actions при переходе к другому проекту.

## Jobs

`packages/features/jobs` и `packages/features/job-details` — независимые фичи.
Первая предоставляет `jobs.list` с общим списком и формой создания именованного черновика;
вторая предоставляет `jobs.details` с планом пассов, результатами и чатом редактора.
Оба entrypoint экспортируют только `slots` и не импортируют друг друга или Library.

Хост владеет маршрутами `/jobs`, `/jobs/[jobId]`, контейнерами этих слотов и одним
пунктом Jobs в desktop/mobile navigation. На странице детализации хост передаёт
`jobId` через общий `ResourceScopeProvider`; детали не создают отдельную иконку.
Список и состояние активных пассов обновляются раз в пять секунд. Для старых задач есть
подписка на статус джоба. Доступна ручная кнопка обновления.
API hooks и query cache остаются в `api`, создание и invalidation — в `actions`.
Создание через API требует редактора. Чтение публичное. API принимает новые черновики с
`definition.passes` и поддерживает прежний формат `type` и `input` на время перехода.
Форма создаёт черновик с пустым планом и открывает `/jobs/[jobId]`. Чат использует общие
компоненты `ui-kit` и API истории по `jobId`. Карточку пасса также использует чат проекта.
Кнопка запуска отдельно переводит сохранённый черновик в очередь и закрывает его для правок.

## Карта модулей

`npm run modules:scan` строит `docs/frontend-modules.json`: дерево слотов каждого
workspace и используемые actions/селекторы с исходными файлами и строками. Анализ использует
TypeScript AST и type checker. Формат и ограничения описаны в [frontend-module-map.md](frontend-module-map.md).
`npm run modules:check` проверяет актуальность отчёта в CI.

## Проверки

`npm run boundaries:check` анализирует статические, type-only, re-export, dynamic и require imports,
проверяет отсутствие циклов между пакетами и запрещает host → feature implementation imports.
Host может импортировать только объекты `slots` в единственном каталоге. Публичные entrypoints
фич экспортируют только `slots`; runtime слотов остаётся у хоста. Проверки типов дополнительно
проверяют неизвестные пути, опечатки и обязательные props компонентов. Интеграционные тесты
проверяют порядок, пустые слоты, доступ к provider-данным, сохранение mount и cleanup,
а также реальное добавление/удаление DOF через слоты и общий API/cache.
Тесты могут собирать providers и использовать private implementation своей проверяемой фичи.

```bash
npm ci
npm run api:check
npm run boundaries:check
npm run modules:check
npm run typecheck
npm run lint
npm test
npm run build
npm run format:check
```

Начать ревью: `store/src/editor-store.ts`, `actions/src/create-editor-actions.ts`,
`api/src/resources`, `slots/src/feature-slots.ts`, затем `apps/host/src/composition/feature-slots.ts`,
`apps/host/src/providers` и публичные `features/*/src/index.ts`.

## Чтение editor state

Фичи получают только разделы через `useCameraState()` (`camera`),
`usePlaybackState()` (`playback`), `useEditorTool()` (`tool`) и
`useSceneInteraction()` (`sceneInteraction`), `useChatComposerState()` (`chatComposer`). Хуки подписываются на соответствующий
раздел Zustand; обновление другого раздела не вызывает перерисовку подписчика.
`useProjectId` и `useAssetId` остаются хуками resource scope.

Фичи не импортируют `useEditorStoreApi`, общий `useEditorStore`, `EditorState`,
создание стора или внутренние пути store-пакета. `boundaries:check` проверяет
эту границу по AST, включая алиасы и namespace/dynamic imports. Сам store и его
императивный API остаются деталями общей инфраструктуры; изменения выполняют actions.
Обработчики, установленные эффектом, читают актуальные значения хуков через
React `useEffectEvent`, сохраняя время жизни подписки. Playback считывает elapsed
при запуске сессии и ведёт локальный счётчик кадров, не перезапуская RAF на каждом кадре.

## Пользовательские настройки

`useUserSettings()` из `@camera-path/store` возвращает только данные и статус
настроек. `useUserSettingsActions()` из `@camera-path/actions` предоставляет
`save(changes)` и `retry()`. Фичи не используют API hooks для пользовательских
настроек и не получают методы изменения из selector hooks.

Хост создаёт один `createUserSettingsStore()` и один `createUserSettingsActions(store)`
на всё приложение в `apps/host/src/providers/user-settings-provider.tsx`, выше project
providers. Смена проекта не сбрасывает настройки. Actions загружают значения через
HTTP client из API, восстанавливают localStorage, сохраняют изменения и обновляют
Zustand. У API больше нет settings provider или дополнительной копии этих данных
в query cache. Переключение рендерера сохраняет предпочтение и перезагружает документ,
не переключая существующий Canvas на лету. Ответы старой сессии не перезаписывают
новые настройки гостя.
