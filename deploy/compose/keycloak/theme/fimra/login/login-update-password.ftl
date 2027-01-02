<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('password','password-confirm'); section>
<#if section = "header">
  ${msg("updatePasswordTitle")}
<#elseif section = "form">
  <#assign problem = messagesPerField.getFirstError('password','password-confirm')>
  <ul class="rules" id="password-rules">
    <li>${msg("fimraRuleLength")}</li>
    <li>${msg("fimraRuleUserId")}</li>
    <li>${msg("fimraRuleWords")}</li>
  </ul>
  <form id="kc-passwd-update-form" action="${url.loginAction}" method="post" novalidate onsubmit="login.disabled = true; return true;">
    <label for="password-new">${msg("passwordNew")}</label>
    <input id="password-new" name="password-new" type="password" autocomplete="new-password" autofocus aria-describedby="password-rules<#if problem?has_content> password-problem</#if>"
      <#if problem?has_content>aria-invalid="true"</#if>>
    <label for="password-confirm">${msg("passwordConfirm")}</label>
    <input id="password-confirm" name="password-confirm" type="password" autocomplete="new-password" <#if problem?has_content>aria-invalid="true" aria-describedby="password-problem"</#if>>
    <label class="show"><input type="checkbox" data-show-password="password-new password-confirm"> ${msg("fimraShowPassword")}</label>
    <#if problem?has_content>
    <p class="notice is-error" id="password-problem" role="alert">${kcSanitize(problem)?no_esc}</p>
    </#if>
    <input type="hidden" name="logout-sessions" value="on">
    <button type="submit" id="kc-submit" name="login">${msg("fimraSavePassword")}</button>
    <#if isAppInitiatedAction??>
    <button type="submit" class="quiet" id="kc-cancel" name="cancel-aia" value="true">${msg("doCancel")}</button>
    </#if>
  </form>
</#if>
</@layout.registrationLayout>
