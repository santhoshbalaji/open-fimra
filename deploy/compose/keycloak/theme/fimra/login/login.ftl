<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password'); section>
<#if section = "header">
  ${msg("loginAccountTitle")}
<#elseif section = "form">
  <#assign problem = messagesPerField.getFirstError('username','password')>
  <form id="kc-form-login" action="${url.loginAction}" method="post" novalidate onsubmit="login.disabled = true; return true;">
    <#if !usernameHidden??>
    <label for="username">${msg("username")}</label>
    <input id="username" name="username" value="${(login.username!'')}" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus
      <#if problem?has_content>aria-invalid="true" aria-describedby="sign-in-problem"</#if>>
    </#if>
    <label for="password">${msg("password")}</label>
    <input id="password" name="password" type="password" autocomplete="current-password" <#if usernameHidden??>autofocus</#if>
      <#if problem?has_content>aria-invalid="true" aria-describedby="sign-in-problem"</#if>>
    <label class="show"><input type="checkbox" data-show-password="password"> ${msg("fimraShowPassword")}</label>
    <#if problem?has_content>
    <p class="notice is-error" id="sign-in-problem" role="alert">${kcSanitize(problem)?no_esc}</p>
    </#if>
    <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>>
    <button type="submit" id="kc-login" name="login">${msg("doLogIn")}</button>
  </form>
  <p class="help">${msg("fimraForgotPassword")}</p>
</#if>
</@layout.registrationLayout>
