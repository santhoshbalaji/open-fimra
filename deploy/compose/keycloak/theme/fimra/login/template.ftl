<#-- One plain column in the look of fimra.cloud: the logo, the page's words and form, and the independence line. -->
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false>
<!DOCTYPE html>
<html lang="${lang}" data-look>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="robots" content="noindex, nofollow">
  <title><#nested "header"> · Open FIMRA</title>
  <#list properties.styles?split(' ') as style>
  <link href="${url.resourcesPath}/${style}" rel="stylesheet">
  </#list>
  <#if properties.scripts?has_content>
  <#list properties.scripts?split(' ') as script>
  <script src="${url.resourcesPath}/${script}" defer></script>
  </#list>
  </#if>
</head>
<body class="${bodyClass}" data-page-id="login-${pageId}">
  <header class="top">
    <span class="brand">
      <img class="logo-light" src="${url.resourcesPath}/img/lockup-light.svg" alt="Open FIMRA" width="166" height="32">
      <img class="logo-dark" src="${url.resourcesPath}/img/lockup-dark.svg" alt="Open FIMRA" width="166" height="32">
    </span>
  </header>
  <main>
    <h1 id="kc-page-title"><#nested "header"></h1>
    <#if msg("fimraRealmNotice")?has_content && msg("fimraRealmNotice") != "fimraRealmNotice">
    <p class="realm-notice">${msg("fimraRealmNotice")}</p>
    </#if>
    <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
    <p class="who">${msg("fimraSignedInAs", auth.attemptedUsername)} <a href="${url.loginRestartFlowUrl}">${msg("fimraNotYou")}</a></p>
    </#if>
    <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
    <p class="notice is-${message.type}" role="<#if message.type = 'error'>alert<#else>status</#if>">${kcSanitize(message.summary)?no_esc}</p>
    </#if>
    <#nested "form">
    <#if displayInfo><div class="info"><#nested "info"></div></#if>
  </main>
  <footer>
    <p>${msg("fimraIndependent")}</p>
    <a class="emergency" href="tel:112">${msg("fimraEmergency")}</a>
  </footer>
</body>
</html>
</#macro>
