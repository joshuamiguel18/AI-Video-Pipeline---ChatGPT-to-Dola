// Where the buttons and boxes are on each site. If ChatGPT or Dola redesign
// their pages and a step stops working, these are what need updating.
window.AIVP_SELECTORS = {
  chatgpt: {
    url: 'https://chatgpt.com/',
    composer: "#prompt-textarea, textarea[name='prompt'], [contenteditable='true'][role='textbox'], form textarea",
    sendButton: "[data-testid='send-button'], #composer-submit-button, button[aria-label='Send message'], form button[type='submit']",
    stopButton: "[data-testid='stop-button'], button[aria-label*='Stop' i]:not([aria-label*='dictation' i])",
    loginButton: "[data-testid='login-button']",
    loginText: 'Log in',
    images: "img[alt*='Generated image' i], [data-message-role='assistant'] img, [data-message-author-role='assistant'] img, main img",
    assistantMessage: "[data-message-role='assistant'], [data-message-author-role='assistant'], [data-turn='assistant']",
    userMessage: "[data-message-role='user'], [data-message-author-role='user'], [data-turn='user']",
    // the conversation area, and the mark ChatGPT puts on an answer once it's complete
    transcript: "[data-conversation-transcript], main",
    replyComplete: "[data-message-complete]",
    fileInput: "input[type='file']",
    busyText: ['Creating image', 'Generating image'],
    minImageWidth: 400,
    noImageGraceMs: 45000
  },
  dola: {
    url: 'https://www.dola.com/chat/create-image',
    chatUrl: 'https://www.dola.com/chat',
    composer: "[data-testid='chat_input']",
    createVideo: "[data-testid='skill_bar_button_17']",
    loginButton: "[data-testid='to_login_button']",
    videoTab: "[data-testid='creation-skill-switch-tab-video']",
    fileInput: "[data-testid='upload-file-input']",
    editor: "[data-testid='chat_input_input'] [contenteditable='true'], .tiptap.ProseMirror[contenteditable='true']",
    sendButton: "[data-testid='chat_input_send_button']",
    ratioButton: "[data-testid='chat_input_action_video-ratio']",
    durationButton: "[data-testid='chat_input_action_video-duration']",
    ignoreVideosInside: "nav, aside, header, [data-testid*='sidebar' i], [data-testid*='template' i], [data-testid='chat_input'], [data-testid*='user_message' i]",
    downloadButtons: "[data-testid*='download' i], [aria-label*='download' i], [title*='download' i], a[download], [class*='download' i]",
    refusedPatterns: [
      "(?:can['’]?t|cannot|couldn['’]?t|unable to) (?:generate|create|produce) (?:the |this |that |your )?(?:requested )?(?:content|video|request)",
      '(?:request|prompt|content) (?:was |is |has been )?(?:rejected|blocked|refused)'
    ],
    creditHints: "[data-testid*='credit' i], [data-testid*='point' i], [class*='credit' i], [aria-label*='credit' i]",
    // New text on the Dola page matching one of these means the account is out of credits.
    noCreditsPatterns: [
      'insufficient (credit|point|balance|quota)',
      'not enough (credit|point|quota)',
      'out of (credit|point)',
      'no (more )?(free )?(credit|point)s?( left| remaining)',
      '(credit|point)s? (have |has )?(been )?(used up|run out|exhausted)',
      'r[au]n out of',
      'reached[^.]{0,40}limit',
      'limit[^.]{0,20}reached',
      "today'?s[^.]{0,30}(limit|quota)",
      '(daily|free) (limit|quota)',
      '(try|come) back tomorrow',
      'try again tomorrow',
      '(credit|point|balance|quota)s? (is |are )?(insufficient|not enough)',
      'not enough (balance|energy|coins?|tokens?)',
      "(have|has|'ve|been|are|is) (been )?used up",
      'used up (all|your|today)',
      "you'?ve used (all|up)",
      'no (remaining|available|more) (credits?|points?|generations?|videos?|uses|tries|times|attempts|chances|quota)',
      '(generations?|videos?|uses|tries|times|attempts|chances|credits?|points?) (left|remaining)\\W{0,3}0\\b',
      '\\b0 (credits?|points?|generations?|videos?|uses|tries|times|attempts|chances) (left|remaining)',
      '(quota|allowance)[^.]{0,30}(exceeded|used|reached|exhausted|over|finished)',
      'exceeded[^.]{0,30}(quota|limit|allowance)',
      'maximum number of (video |image )?(generations?|videos?|creations?)',
      'limit (for )?today'
    ],
    // New text after Send matching one of these means Dola started making the video.
    startedPatterns: [
      'generating',
      'creating',
      'in (the )?queue',
      'queu(ed|ing)',
      'rendering',
      'processing',
      '\\b\\d{1,3}\\s?%',
      'estimated',
      'please wait',
      'being (generated|created|made)',
      'will be ready'
    ],
    // Text saying Dola is overloaded ("high demand"). The account rests for a while and the
    // tool carries on with another one, then logs back in to it later.
    highDemandPatterns: [
      'high demand',
      'heavy (traffic|load|demand)',
      'too many (people|users)',
      'servers? (is |are )?(busy|overloaded)',
      'system (is )?(busy|overloaded)',
      'busy right now',
      'overloaded',
      'at capacity',
      'experiencing (high|heavy|a high)'
    ],
    googleButtonText: 'Continue with Google',
    // New text after pressing Send matching one of these means too many videos are running
    // on this account at once: the tool sends the next ones from another account.
    busyPatterns: [
      'too many (tasks|requests|generations|videos|jobs)',
      'maximum (number of )?(concurrent|simultaneous|parallel)',
      '(concurrent|simultaneous|parallel|at the same time|at a time)[^.]{0,40}(limit|maximum|at most|only)',
      '(limit|maximum|at most|only)[^.]{0,40}(concurrent|simultaneous|parallel|at the same time|at a time)',
      'queue (is )?full',
      'wait (for|until)[^.]{0,40}(finish|complete)'
    ],
    // New text matching one of these means the video generation failed.
    failPatterns: [
      'generation failed',
      'failed to generate',
      "(unable|couldn'?t|could not) (to )?generate",
      'violat(es|ed|ion)',
      'something went wrong'
    ]
  },

  // Google's "Choose an account" page, used to log Dola back in with a saved Google account.
  google: {
    account: '[data-identifier], [data-email]',
    password: "input[type='password']",
    email: "input[type='email'], input#identifierId",
    continueText: 'Continue'
  }
};
